import { brandedVerification, requestVerification } from './verification.js';
import { logger } from '../../lib/logger.js';
import { Router, type ErrorRequestHandler, type Request } from 'express';
import { rateLimit } from 'express-rate-limit';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { authenticate, register, remove, firebase } from './auth.js';
import {
  atomic,
  users,
  rows,
  database,
  Failure,
  check,
  day,
  hash,
  name,
  key,
  level,
  settings,
  preferences,
  visible,
  type Context,
  type Player,
} from './model.js';
import { complete, sync } from './play.js';
import { campaign } from './campaign.js';
import { change, board, friends, facebook, metaFriends, blocked } from './social.js';
import { configSchema, defaults, daily, inventory, missions, spend } from './economy.js';
import { purchase, webhook, receipt, binding } from './stores.js';
import { admin, ingest } from './reports.js';
const id = (req: Request) => key.parse(req.params.id);
const avatar = z.int().min(0).max(99);
const profile = z
  .strictObject({ displayName: name.optional(), avatarId: avatar.optional() })
  .refine((v) => Object.keys(v).length > 0);
const errors: ErrorRequestHandler = (error, req, res, _next) => {
  const e =
    error instanceof Failure
      ? error
      : error instanceof z.ZodError || error instanceof SyntaxError
        ? new Failure(400, 'INVALID_INPUT')
        : error?.code === 11000
          ? new Failure(409, 'DUPLICATE')
          : new Failure(503, 'HOURGLASS_UNAVAILABLE');
  if (e.status >= 500) {
    logger.error('Hourglass request failed', {
      code: e.code,
      requestId: req.id,
      error: req.path !== '/auth/verification' && error instanceof Error ? error : undefined,
    });
  }
  res.status(e.status).json({ code: e.code, requestId: req.id });
};
export function createHourglassRouter(): Router {
  const r = Router();
  r.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  r.use(rateLimit({ windowMs: 60000, limit: 60 }));
  r.get(['/config', '/config/version'], async (req, res) => {
    const doc = await rows(await database(), 'gameConfig').findOne({ _id: 'current' });
    const config = configSchema.parse(doc?.config ?? defaults);
    res.json(
      req.path.endsWith('version')
        ? {
            version: doc?.version ?? 0,
            minVersion: config.minVersion,
            brandedVerification: brandedVerification(),
            maintenance: config.maintenance,
          }
        : { ...config, version: doc?.version ?? 0 },
    );
  });
  for (const store of ['apple', 'google'])
    r.post('/webhooks/' + store, async (req, res) => {
      res.json(await webhook(store, req.body, req.get('authorization')));
    });
  admin(r);
  r.post(['/analytics/events', '/analytics/events/batch'], async (req, res, next) => {
    if (req.get('authorization')) return next();
    res.json(await ingest(await database(), req));
  });
  r.use((req, res, next) => {
    if (req.body === undefined) req.body = {};
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      res.status(400).json({ code: 'INVALID_INPUT', requestId: req.id });
      return;
    }
    next();
  });
  r.post('/auth/verification', rateLimit({ windowMs: 60000, limit: 10 }), requestVerification);
  r.use(authenticate);
  r.delete('/auth/account', async (_req, res) => {
    check(
      !(await rows(await database(), 'revoked').findOne({ _id: res.locals.digest })),
      401,
      'SESSION_REVOKED',
    );
    await remove(res.locals.identity);
    res.sendStatus(204);
  });
  r.use(async (_req, res, next) => {
    const identity: DecodedIdToken = res.locals.identity;
    const p = await register(identity, res.locals.digest);
    res.locals.player = p;
    next();
  });
  r.use(
    ['/friends/search', '/friends/facebook/sync', '/friends/requests'],
    rateLimit({ windowMs: 60000, limit: 12 }),
  );
  type Handler = (ctx: Context, req: Request, op: string) => Promise<unknown> | unknown;
  function route(
    method: 'get' | 'post' | 'patch' | 'delete',
    path: string,
    fn: Handler,
    mutate = method !== 'get',
  ) {
    r[method](path, async (req, res) => {
      const db = await database(),
        player: Player = res.locals.player,
        uid = player._id;
      const result = await atomic(db, async (session) => {
        const p = await users(db).findOne({ _id: uid, active: true }, { session });
        check(p, 403, 'ACCOUNT_UNAVAILABLE');
        const ctx = { p, db, session };
        if (mutate) {
          const cfg = await config(ctx);
          check(!cfg.maintenance, 503, 'MAINTENANCE');
          if (cfg.minVersion !== '0.0.0') {
            const current = z
              .string()
              .regex(/^\d+\.\d+\.\d+$/)
              .parse(req.get('X-Game-Version'))
              .split('.')
              .map(Number);
            const diff = cfg.minVersion
              .split('.')
              .map((v, i) => current[i]! - Number(v))
              .find((v) => v !== 0);
            check(diff === undefined || diff > 0, 426, 'UPDATE_REQUIRED');
          }
        }

        if (!mutate) return fn(ctx, req, '');
        const op = key.parse(req.get('Idempotency-Key') ?? req.body?.operationId);
        check(!req.body?.operationId || op === req.body.operationId, 400, 'OPERATION_MISMATCH');
        const _id = hash(JSON.stringify([uid, op])),
          ops = rows(db, 'operations'),
          fingerprint = hash(JSON.stringify([method, req.path, req.body]));
        const prior = await ops.findOne({ _id }, { session });
        if (prior) {
          check(prior.fingerprint === fingerprint, 409, 'OPERATION_REUSED');
          return prior.result;
        }
        const wasTutorial = p.tutorialActions;
        const value = await fn(ctx, req, op);
        if (wasTutorial !== 3 && p.tutorialActions === 3)
          await rows(db, 'inbox').updateOne(
            { _id: hash('tutorial:' + uid) },
            {
              $setOnInsert: {
                uid,
                type: 'tutorial',
                read: false,
                time: new Date(),
                expires: new Date(Date.now() + 365 * day),
              },
            },
            { session, upsert: true },
          );
        p.version++;
        const output = { ...(value as Record<string, unknown>), version: p.version };
        await users(db).replaceOne({ _id: uid }, p, { session });
        await ops.insertOne(
          { _id, uid, fingerprint, result: output, time: new Date() },
          { session },
        );
        return output;
      });
      res.json(result);
    });
  }
  const get = (path: string, fn: Handler) => route('get', path, fn);
  const post = (path: string, fn: Handler) => route('post', path, fn);
  const config = async ({ db, session }: Context) =>
    configSchema.parse(
      (await rows(db, 'gameConfig').findOne({ _id: 'current' }, { session }))?.config ?? defaults,
    );
  const sessionInfo = ({ p }: Context) => ({
    ...visible(p),
    id: p._id,
    friendCode: p.friendCode,
    version: p.version,
    settings: p.settings,
    storeBinding: binding(p),
  });
  route('post', '/auth/login', sessionInfo, false);
  get('/auth/session', sessionInfo);
  r.post('/auth/logout', async (_req, res) => {
    await rows(await database(), 'revoked').updateOne(
      { _id: res.locals.digest },
      { $set: { uid: res.locals.identity.uid, expires: new Date(res.locals.identity.exp * 1000) } },
      { upsert: true },
    );
    res.sendStatus(204);
  });
  r.post('/auth/logout-all', async (_req, res) => {
    await getAuth(firebase()).revokeRefreshTokens(res.locals.identity.uid);
    res.sendStatus(204);
  });
  r.all(['/auth/providers', '/auth/sync-providers'], async (req, res) => {
    check(req.method === (req.path.endsWith('sync-providers') ? 'POST' : 'GET'), 405, 'METHOD');
    const uid = res.locals.identity.uid,
      providers = (await getAuth(firebase()).getUser(uid)).providerData.map((v) => v.providerId);
    if (req.method === 'POST')
      await users(await database()).updateOne(
        { _id: uid },
        {
          $set: { providers },
          ...(!providers.includes('facebook.com') ? { $unset: { meta: 1, matches: 1 } } : {}),
        },
      );
    res.json({ providers });
  });
  get('/profile', ({ p }) => ({ id: p._id, displayName: p.displayName }));
  route('patch', '/profile', ({ p }, req) => {
    Object.assign(p, profile.parse(req.body));
    return visible(p);
  });
  post('/profile/avatar', ({ p }, req) => {
    p.avatarId = avatar.parse(req.body.avatarId);
    return visible(p);
  });
  route('patch', '/profile/settings', ({ p }, req) => {
    Object.assign(p.settings, settings.partial().parse(req.body));
    if (!p.settings.facebook) {
      delete p.meta;
      Reflect.deleteProperty(p, 'matches');
    }
    return p.settings;
  });
  get('/profile/statistics', ({ p }) => ({
    stars: p.stars,
    completed: p.verified.filter(Boolean).length,
    personalStars: p.best.reduce((a, b) => a + b, 0),
  }));
  for (const path of ['/players/:publicId', '/friends/search'])
    get(path, async ({ db, p }, req) => {
      const q = key.parse(req.params.publicId ?? req.query.q);
      const other = await users(db).findOne({
        active: true,
        _id: { $nin: await blocked(db, p) },
        $or: [{ publicId: q }, { friendCode: q }],
      });
      check(other, 404, 'PLAYER_NOT_FOUND');
      return visible(other);
    });
  get('/progress', async ({ p, db, session }) => ({
    ...sessionInfo({ p, db, session }),
    ...inventory(p),
    best: p.best,
    verified: p.verified,
    stars: p.stars,
    coins: p.coins,
    tutorialActions: p.tutorialActions,
    legacy: p.legacy,
    campaign: p.save,
    daily: daily(p, await config({ p, db, session })),
    missions: missions(p, await config({ p, db, session })),
    preferences: p.preferences,
    results: await rows(db, 'levelResults')
      .find({ uid: p._id }, { session, projection: { uid: 0, _id: 0 } })
      .toArray(),
  }));
  for (const mode of ['sync', 'migrate'])
    post('/progress/' + mode, ({ p }, req) => sync(p, req.body, mode === 'migrate'));
  get('/levels', ({ p }) => ({
    levels: campaign.map(([sections, target], i) => ({
      levelId: i + 1,
      palace: 1 + Math.floor(i / 100),
      sections,
      target,
      best: p.best[i],
      unlocked: i === 0 || !!p.best[i - 1],
    })),
  }));
  get('/levels/:levelId', ({ p }, req) => {
    const n = level.parse(req.params.levelId);
    return { levelId: n, best: p.best[n - 1], verified: p.verified[n - 1], board: campaign[n - 1] };
  });
  post('/levels/:levelId/start', async ({ p, db, session }, req) => {
    const n = level.parse(req.params.levelId);
    check(n === 1 || p.verified[n - 2], 409, 'LOCKED');
    const attemptId = randomUUID();
    await rows(db, 'attempts').insertOne(
      {
        _id: attemptId,
        uid: p._id,
        level: n,
        time: new Date(),
        expires: new Date(Date.now() + day),
      },
      { session },
    );
    return { attemptId, revision: 9 };
  });
  post('/levels/:levelId/complete', (ctx, req, op) =>
    complete(ctx, level.parse(req.params.levelId), req.body, op),
  );
  for (const kind of ['', 'friends', 'me', 'around-me', 'weekly', 'history'])
    get('/leaderboard' + (kind ? '/' + kind : ''), async (ctx, req) => {
      check((await config(ctx)).leaderboard, 503, 'DISABLED');
      return board(ctx.db, ctx.p, kind, req.query);
    });
  for (const state of ['accepted', 'blocked', 'pending'])
    get(
      '/friends' + (state === 'accepted' ? '' : state === 'pending' ? '/requests' : '/blocked'),
      async ({ db, p }) => {
        const ids = await friends(db, p, state);
        const players = await users(db)
          .find({ _id: { $in: ids }, active: true })
          .toArray();
        const links = await rows(db, 'friendships').find({ members: p._id, state }).toArray();
        return {
          players: players.map((v) => {
            const l = links.find((x) => x.members.includes(v._id));
            return { ...visible(v), id: l?._id, incoming: l?.sender !== p._id };
          }),
        };
      },
    );
  post('/friends/requests', (ctx, req) =>
    change(ctx, 'request', key.parse(req.body?.friendCode ?? req.body?.publicId)),
  );
  for (const action of ['accept', 'decline'])
    post('/friends/requests/:id/' + action, (ctx, req) => change(ctx, action, id(req)));
  route('delete', '/friends/requests/:id', (ctx, req) => change(ctx, 'cancel', id(req)));
  route('delete', '/friends/:publicId', (ctx, req) =>
    change(ctx, 'remove', key.parse(req.params.publicId)),
  );
  for (const method of ['post', 'delete'] as const)
    route(method, '/friends/:publicId/block', (ctx, req) =>
      change(ctx, method === 'post' ? 'block' : 'unblock', key.parse(req.params.publicId)),
    );
  get('/friends/facebook', ({ db, p }) => metaFriends(db, p));
  route('post', '/friends/facebook/sync', ({ db, p }, req) => facebook(db, p, req.body), false);
  r.post(['/analytics/events', '/analytics/events/batch'], async (req, res) => {
    res.json(await ingest(await database(), req, res.locals.player));
  });
  get('/economy/balance', ({ p }) => ({ coins: p.coins }));
  get('/inventory', ({ p }) => inventory(p));
  get('/shop', config);
  get('/rewards/daily', async (ctx) => daily(ctx.p, await config(ctx)));
  for (const path of ['/missions', '/missions/daily'])
    get(path, async (ctx) => missions(ctx.p, await config(ctx)));
  for (const path of [
    '/shop/purchase',
    '/inventory/equip',
    '/inventory/use',
    '/inventory/upgrade',
    '/rewards/daily/claim',
    '/rewards/advertisement/claim',
    '/missions/:id/claim',
    '/inbox/:id/claim',
  ])
    post(path, async (ctx, req, op) =>
      spend(ctx, path, req.body, await config(ctx), op, req.params.id ? id(req) : ''),
    );
  for (const [path, n] of [
    ['/economy/transactions', 'transactions'],
    ['/purchases/history', 'purchases'],
    ['/inbox', 'inbox'],
  ] as const)
    get(path, ({ db, p }, req) =>
      rows(db, n)
        .find(
          { uid: p._id, ...(n === 'inbox' ? { expires: { $gt: new Date() } } : {}) },
          { projection: { uid: 0, sender: 0 } },
        )
        .sort({ time: -1, _id: 1 })
        .skip(
          z.coerce
            .number()
            .int()
            .min(0)
            .max(1000000)
            .parse(req.query.offset ?? 0),
        )
        .limit(100)
        .toArray(),
    );
  get('/inbox/unread-count', async ({ db, p }) => ({
    count: await rows(db, 'inbox').countDocuments({
      uid: p._id,
      read: false,
      expires: { $gt: new Date() },
    }),
  }));
  route('patch', '/inbox/:id/read', async ({ db, p, session }, req) => {
    check(
      (
        await rows(db, 'inbox').updateOne(
          { _id: id(req), uid: p._id, expires: { $gt: new Date() } },
          { $set: { read: true } },
          { session },
        )
      ).matchedCount,
      404,
      'MISSING',
    );
    return { read: true };
  });
  route('delete', '/inbox/:id', async ({ db, p, session }, req) => ({
    removed: (await rows(db, 'inbox').deleteOne({ _id: id(req), uid: p._id }, { session }))
      .deletedCount,
  }));
  for (const store of ['apple', 'google'])
    r.post('/purchases/' + store + '/verify', async (req, res) => {
      res.json(await purchase({ ...req.body, store }, res.locals.player));
    });
  r.post('/purchases/restore', async (req, res) => {
    const results = [];
    for (const v of z.array(receipt).min(1).max(20).parse(req.body?.receipts))
      results.push(await purchase(v, res.locals.player));
    res.json({ results });
  });
  get('/notifications/preferences', ({ p }) => p.preferences);
  route('patch', '/notifications/preferences', ({ p }, req) =>
    Object.assign(p.preferences, preferences.partial().parse(req.body)),
  );
  post('/devices/register', async ({ db, p, session }, req) => {
    const { deviceId, token, platform } = z
      .object({
        deviceId: key,
        token: z.string().min(20).max(4096),
        platform: z.enum(['ios', 'android']),
      })
      .parse(req.body);
    const c = rows(db, 'devices');
    await c.deleteMany({ uid: p._id, deviceId }, { session });
    await c.replaceOne(
      { _id: hash(token), uid: p._id },
      {
        _id: hash(token),
        uid: p._id,
        deviceId,
        platform,
        token,
        time: new Date(),
        expires: new Date(Date.now() + 90 * day),
      },
      { session, upsert: true },
    );
    return { deviceId };
  });
  route('delete', '/devices/:id', async ({ db, p, session }, req) => ({
    removed: (await rows(db, 'devices').deleteOne({ uid: p._id, deviceId: id(req) }, { session }))
      .deletedCount,
  }));
  r.use(errors);
  return r;
}

export function createHourglassDashboard(): Router {
  const router = Router();
  router.use(rateLimit({ windowMs: 60000, limit: 60 }));
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  admin(router);
  router.use(errors);
  return router;
}
