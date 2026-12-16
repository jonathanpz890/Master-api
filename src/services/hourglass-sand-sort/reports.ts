import { timingSafeEqual } from 'node:crypto';
import type { Router, RequestHandler } from 'express';
import { z } from 'zod';
import { database, atomic, users, rows, check, key, hash, ledger, visible, day } from './model.js';
import { configSchema, defaults, inventory } from './economy.js';
import { report, reports } from './analytics.js';
export { ingest } from './analytics.js';
function permission(scope: string): RequestHandler {
  return (req, res, next) => {
    const secret = process.env.DASHBOARD_KEY?.trim(),
      token = Buffer.from(req.get('authorization') ?? ''),
      expected = Buffer.from('Bearer ' + secret);
    check(secret && secret.length >= 32, 503, 'ADMIN_UNAVAILABLE');
    check(token.length === expected.length && timingSafeEqual(token, expected), 401, 'ADMIN_AUTH');
    const actor = key.parse(req.get('X-Admin-Actor'));
    const roles = z
      .record(
        key,
        z.object({ digest: z.string().regex(/^[a-f0-9]{64}$/), permissions: z.array(key) }),
      )
      .parse(JSON.parse(process.env.HOURGLASS_ADMINS ?? '{}'));
    const entry = Object.hasOwn(roles, actor) ? roles[actor] : undefined;
    check(
      entry &&
        entry.permissions.includes(scope) &&
        timingSafeEqual(Buffer.from(entry.digest), Buffer.from(hash(req.get('X-Admin-Key') ?? ''))),
      403,
      'ADMIN_PERMISSION',
    );
    res.locals.actor = actor;
    next();
  };
}
export function admin(r: Router) {
  r.get(
    [...reports.map((n) => '/analytics/' + n), '/analytics/levels/:levelId'],
    permission('analytics'),
    async (req, res) => {
      res.json(await report(await database(), req));
    },
  );
  r.get('/admin/players', permission('players'), async (req, res) => {
    const q = z.string().min(1).max(50).parse(req.query.q);
    res.json(
      (
        await users(await database())
          .find({ $or: [{ publicId: q }, { friendCode: q }, { displayName: q }] })
          .limit(50)
          .toArray()
      ).map(visible),
    );
  });
  r.get(
    ['/admin/players/:id', '/admin/players/:id/:section'],
    permission('players'),
    async (req, res) => {
      const db = await database(),
        p = await users(db).findOne({ publicId: key.parse(req.params.id) });
      check(p, 404, 'MISSING');
      switch (req.params.section) {
        case 'transactions':
          res.json(
            await rows(db, 'transactions')
              .find({ uid: p._id }, { projection: { uid: 0 } })
              .sort({ time: -1 })
              .limit(100)
              .toArray(),
          );
          break;
        case 'progress':
          res.json({ best: p.best, verified: p.verified, stars: p.stars, version: p.version });
          break;
        case 'inventory':
          res.json(inventory(p));
          break;
        default:
          res.json({
            ...visible(p),
            active: p.active,
            eligible: p.eligible,
            coins: p.coins,
            createdAt: p.createdAt,
          });
      }
    },
  );
  r.get('/admin/audit', permission('audit'), async (_req, res) => {
    res.json(
      await rows(await database(), 'adminAudit')
        .find()
        .sort({ time: -1 })
        .limit(100)
        .toArray(),
    );
  });
  r.get('/admin/suspicious', permission('audit'), async (_req, res) => {
    res.json(
      await rows(await database(), 'transactions')
        .aggregate([
          { $match: { time: { $gt: new Date(Date.now() - day) } } },
          {
            $group: {
              _id: '$uid',
              operations: { $sum: 1 },
              credits: { $sum: { $max: ['$amount', 0] } },
            },
          },
          { $match: { $or: [{ operations: { $gt: 500 } }, { credits: { $gt: 100000 } }] } },
          { $limit: 100 },
          { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'p' } },
          { $project: { _id: 0, operations: 1, credits: 1, publicId: { $first: '$p.publicId' } } },
        ])
        .toArray(),
    );
  });
  for (const action of [
    'balance',
    'grant',
    'suspend',
    'exclude',
    'config',
    'shop',
    'rewards',
    'missions',
    'inbox',
  ]) {
    r.post('/admin/' + action, permission(action), async (req, res) => {
      const db = await database(),
        actor = res.locals.actor;
      const { operationId, reason, publicId, value } = z
        .strictObject({
          operationId: key,
          reason: z.string().trim().min(3).max(300),
          publicId: key.optional(),
          value: z.unknown(),
        })
        .parse(req.body);
      const _id = hash(JSON.stringify([actor, operationId])),
        fingerprint = hash(JSON.stringify(req.body) + action);
      res.json(
        await atomic(db, async (session) => {
          const audit = rows(db, 'adminAudit'),
            previous = await audit.findOne({ _id }, { session });
          if (previous) {
            check(previous.fingerprint === fingerprint);
            return previous.after;
          }
          let before: unknown, after: unknown;
          if (['config', 'shop', 'rewards', 'missions'].includes(action)) {
            const c = rows(db, 'gameConfig'),
              old = await c.findOne({ _id: 'current' }, { session }),
              base = configSchema.parse(old?.config ?? defaults);
            before = base;
            const patch =
              action === 'shop'
                ? configSchema.pick({ prices: true, skins: true }).parse(value)
                : action === 'missions'
                  ? { missions: value }
                  : action === 'rewards'
                    ? { gifts: value }
                    : configSchema
                        .omit({ prices: true, skins: true, missions: true, gifts: true })
                        .partial()
                        .parse(value);
            after = configSchema.parse({ ...base, ...patch });
            await c.updateOne(
              { _id: 'current' },
              { $set: { config: after }, $inc: { version: 1 } },
              { session, upsert: true },
            );
          } else {
            const p = await users(db).findOne(
              { publicId: key.parse(publicId), deleting: false },
              { session },
            );
            check(p, 404, 'MISSING');
            const snapshot = () => ({
              active: p.active,
              eligible: p.eligible,
              coins: p.coins,
              inventory: structuredClone(inventory(p)),
            });
            before = snapshot();
            if (action === 'balance')
              await ledger(
                { db, p, session },
                'admin:' + _id,
                'admin',
                z.int().min(-1000000).max(1000000).parse(value),
              );
            if (action === 'grant') {
              const { type, index } = z
                .object({ type: z.enum(['skin', 'boost']), index: z.int().min(0).max(9) })
                .parse(value);
              if (type === 'boost') {
                check(index < 7);
                p.stock[index] = p.stock[index]! + 1;
              } else if (!p.skins.includes(index)) p.skins.push(index);
            }
            if (action === 'suspend') p.active = !z.boolean().parse(value);
            if (action === 'exclude') p.eligible = !z.boolean().parse(value);
            if (action === 'inbox') {
              const msg = z
                .strictObject({
                  type: z.enum(['announcement', 'compensation', 'gift']),
                  text: z.string().min(1).max(1000),
                  reward: z.int().min(0).max(100000),
                  days: z.int().min(1).max(90),
                })
                .parse(value);
              await rows(db, 'inbox').insertOne(
                {
                  ...msg,
                  _id,
                  uid: p._id,
                  read: false,
                  expires: new Date(Date.now() + msg.days * day),
                  time: new Date(),
                },
                { session },
              );
            }
            p.version++;
            await users(db).replaceOne({ _id: p._id }, p, { session });
            after = action === 'inbox' ? { messageId: _id, value } : snapshot();
          }
          await audit.insertOne(
            {
              _id,
              actor,
              operationId,
              action,
              publicId,
              reason,
              before,
              after,
              time: new Date(),
              fingerprint,
            },
            { session },
          );
          return after;
        }),
      );
    });
  }
}
