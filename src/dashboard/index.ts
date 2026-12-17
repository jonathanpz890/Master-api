import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { env } from '../config/env.js';
import { requestLogs, captureResponse, newTrace, type Trace } from '../lib/request-logs.js';
import { logger } from '../lib/logger.js';
import type { Readiness } from '../lib/service-readiness.js';
import { catalog } from './catalog.js';
import { connected, counts, insights, records, type AppId } from './records.js';

const apps = Object.keys(catalog) as AppId[];
const integrations = {
  'hourglass-sand-sort': [
    'HOURGLASS_MONGO_URI',
    'HOURGLASS_MONGO_DB',
    'HOURGLASS_FIREBASE_PROJECT_ID',
    'HOURGLASS_FIRESTORE_MODE',
    'HOURGLASS_ADMINS',
  ],
  blueprint: [
    'BLUEPRINT_MONGODB_CONNECTION_URI',
    'BLUEPRINT_ADMIN_USER',
    'BLUEPRINT_ADMIN_PASS',
    'BLUEPRINT_ADMIN_SESSION_SECRET',
    'BLUEPRINT_BAMBU_STUDIO_PATH',
    'BLUEPRINT_THINGIVERSE_API_TOKEN',
    'SPACES_ACCESS_KEY_ID',
    'SPACES_SECRET_ACCESS_KEY',
  ],
  bynder: [
    'BYNDER_MONGO_URI',
    'BYNDER_SESSION_SECRET',
    'BYNDER_GOOGLE_CLIENT_ID',
    'BYNDER_GOOGLE_CLIENT_SECRET',
    'BYNDER_GEMINI_API_KEY',
    'BYNDER_TMDB_API_KEY',
    'BYNDER_SPOONCULAR_API_KEY',
    'SPACES_ACCESS_KEY_ID',
    'SPACES_SECRET_ACCESS_KEY',
  ],
  bingory: [
    'BINGORY_MONGO_URI',
    'BINGORY_SESSION_SECRET',
    'BINGORY_GOOGLE_CLIENT_ID',
    'BINGORY_GOOGLE_CLIENT_SECRET',
    'BINGORY_SERVER_URL',
  ],
  langory: [],
};
function bucket(minute: number) {
  return { minute, total: 0, client: 0, server: 0, ms: 0 };
}
const minute = () => Math.floor(Date.now() / 60000);
function metrics(id: AppId) {
  const bins = Array.from({ length: 60 }, () => bucket(-1));
  const routes = catalog[id].map((route) => ({
    route,
    pattern: new RegExp('^' + route.replace(/:\w+/g, '[^/]+') + '/?$', 'i'),
    hits: 0,
    errors: 0,
    paused: false,
  }));
  return { id, bins, routes, paused: false };
}
type Event = {
  trace: Trace;
  requestId: string;
  id: AppId;
  time: number;
  route: string;
  status: number;
  ms: number;
};
export function dashboard(getReadiness: (() => Readiness) | undefined, limit: number) {
  const runtime = { limit, translations: true };
  const services = apps.map(metrics);
  const recent: Event[] = [];
  const monitor = express.Router();
  for (const service of services) {
    monitor.use('/' + service.id, (req, res, next) => {
      const trace = requestLogs.getStore() ?? newTrace();
      const json = res.json;
      res.json = function (body) {
        if (this.statusCode >= 400)
          requestLogs.run(trace, () => captureResponse(this.statusCode, body));
        return json.call(this, body);
      };
      const start = performance.now();
      const match = (req.method === 'HEAD' ? 'GET' : req.method) + ' ' + req.path;
      const endpoint = service.routes.find((item) => item.pattern.test(match));
      res.once('finish', () => {
        const ms = Math.round(performance.now() - start),
          status = res.statusCode,
          now = minute();
        const slot = now % 60;
        let bin = service.bins[slot];
        if (!bin || bin.minute !== now) service.bins[slot] = bin = bucket(now);
        bin.total++;
        bin.ms += ms;
        if (status >= 500) bin.server++;
        else if (status >= 400) bin.client++;
        if (endpoint) {
          endpoint.hits++;
          if (status >= 400) endpoint.errors++;
        }
        recent.unshift({
          trace,
          requestId: req.id,
          id: service.id,
          time: Date.now(),
          route: endpoint?.route ?? req.method + ' (other)',
          status,
          ms,
        });
        recent.length = Math.min(recent.length, 150);
      });
      if (service.paused || endpoint?.paused) {
        res.status(503).json({ error: 'Temporarily paused for maintenance.' });
        return;
      }
      requestLogs.run(trace, next);
    });
  }
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    next();
  });
  router.use(express.static(fileURLToPath(new URL('./public/', import.meta.url))));
  const api = express.Router();
  router.use('/api', api);
  api.use(
    rateLimit({
      windowMs: 60000,
      limit: 15,
      skipSuccessfulRequests: true,
      handler: (_req, res) => {
        res.status(429).json({ error: 'Too many failed requests. Retry in a minute.' });
      },
    }),
  );
  api.use((req, res, next) => {
    const key = process.env.DASHBOARD_KEY?.trim();
    if (!key || key.length < 32) {
      res.status(503).json({
        error: 'Set DASHBOARD_KEY to at least 32 random characters and restart the API.',
      });
      return;
    }
    const auth = Buffer.from(req.get('authorization') ?? ''),
      expected = Buffer.from('Bearer ' + key);
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      res.status(401).json({ error: 'Invalid dashboard key.' });
      return;
    }
    next();
  });
  api.use(express.json({ limit: '256kb' }));
  api.get('/requests/:traceId', (req, res) => {
    const event = recent.find((e) => e.trace.traceId === req.params.traceId);
    if (!event) {
      res.status(404).json({ error: 'This request has expired. Refresh the activity log.' });
      return;
    }
    res.json(event);
  });
  api.get('/overview', (_req, res) => {
    const health = getReadiness?.().services,
      now = minute();
    res.json({
      environment: env.NODE_ENV,
      uptime: process.uptime(),
      memory: Math.round(process.memoryUsage().rss / 1048576),
      ...runtime,
      now,
      recent: recent.map(({ trace, ...event }) => ({
        ...event,
        traceId: trace.traceId,
        code: trace.code,
        logCount: trace.entries.length,
      })),
      services: services.map(({ id, paused, routes, bins }) => {
        const state =
          id === 'langory'
            ? 'Proxy'
            : id === 'bingory'
              ? connected(id)
                ? 'ready'
                : recent.some((e) => e.id === id && e.status >= 500)
                  ? 'unavailable'
                  : 'On demand'
              : (health?.[
                  id === 'hourglass-sand-sort'
                    ? 'hourglassSandSort'
                    : id === 'blueprint'
                      ? 'print3dHub'
                      : 'bynder'
                ].state ?? 'unknown');
        return {
          id,
          state,
          paused,
          routes: routes.map(({ pattern: _pattern, ...rest }) => rest),
          bins: Array.from({ length: 60 }, (_, i) => {
            const m = now - 59 + i,
              b = bins[m % 60];
            return b?.minute === m ? b : bucket(m);
          }),
          config: integrations[id].map((key) => ({
            key,
            set: Boolean(process.env[key]),
          })),
        };
      }),
    });
  });
  api.patch('/runtime', (req, res) => {
    const change = z
      .strictObject({
        limit: z.number().int().min(1).max(1000000).optional(),
        translations: z.boolean().optional(),
      })
      .safeParse(req.body);
    if (!change.success || !Object.keys(change.data).length) {
      res.sendStatus(400);
      return;
    }
    Object.assign(runtime, change.data);
    logger.info('Dashboard runtime settings changed', change.data);
    res.json(runtime);
  });
  api.patch('/:app/access', (req, res) => {
    const service = services.find((s) => s.id === req.params.app);
    const target =
      req.body?.route === null ? service : service?.routes.find((r) => r.route === req.body?.route);
    if (!target || typeof req.body?.paused !== 'boolean') {
      res.sendStatus(400);
      return;
    }
    target.paused = req.body.paused;
    logger.info('Dashboard access changed', {
      app: req.params.app,
      route: req.body.route,
      paused: target.paused,
    });
    res.json({ ok: true });
  });
  api.get('/hourglass-sand-sort/mail-history', async (_req, res) => {
    const { database } = await import('../services/hourglass-sand-sort/model.js');
    const { mailHistory } = await import('../lib/mail-queue.js');
    const { brandedVerification } = await import('../services/hourglass-sand-sort/verification.js');
    res.json({ enabled: brandedVerification(), history: await mailHistory(await database()) });
  });
  api.get('/:app/counts', async (req, res) => {
    const app = services.find((s) => s.id === req.params.app);
    if (!app) {
      res.sendStatus(404);
      return;
    }
    res.json(await counts(app.id));
  });
  api.get('/:app/insights', async (req, res) => {
    const service = services.find((s) => s.id === req.params.app);
    if (!service) {
      res.sendStatus(404);
      return;
    }
    try {
      res.json(await insights(service.id));
    } catch {
      res.status(503).json({ error: 'Summary unavailable.' });
    }
  });
  api.get('/:app/:model', records);
  api.patch('/:app/:model/:id', records);
  api.use((_req, res) => {
    res.sendStatus(404);
  });
  return { monitor, router, runtime };
}
