import { MongoClient, type Db, type ClientSession, type Document } from 'mongodb';
import { randomBytes, createHash } from 'node:crypto';
import { z } from 'zod';
export const day = 86400000;
export const today = () => Math.floor(Date.now() / day);
export const week = () => today() - ((today() + 3) % 7);
export const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export const key = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
export const level = z.coerce.number().int().min(1).max(1000);
export const name = z
  .string()
  .trim()
  .min(2)
  .max(30)
  .regex(/^[\p{L}\p{N} _-]+$/u);
export const settings = z.strictObject({
  soundEnabled: z.boolean(),
  hapticsEnabled: z.boolean(),
  effectsVolume: z.number().min(0).max(1),
  reducedMotion: z.boolean(),
  sandPalette: z.int().min(0).max(9),
  analytics: z.boolean(),
  facebook: z.boolean(),
});
export const preferences = z.strictObject({
  rewards: z.boolean(),
  missions: z.boolean(),
  social: z.boolean(),
  updates: z.boolean(),
  promos: z.boolean(),
});
export class Failure extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
  }
}
export function check(value: unknown, status = 409, code = 'CONFLICT'): asserts value {
  if (!value) throw new Failure(status, code);
}
export function fresh(uid: string, displayName?: string) {
  const publicId = randomBytes(12).toString('hex');
  return {
    _id: uid,
    publicId,
    friendCode: randomBytes(6).toString('hex'),
    displayName: displayName ?? 'Sand ' + publicId.slice(0, 12),
    avatarId: 0,
    createdAt: new Date(),
    active: true,
    eligible: true,
    deleting: false,
    version: 0,
    coins: 100,
    skins: [0],
    equipped: 0,
    stock: [1, 1, 0, 0, 0, 0, 0],
    ranks: [1, 1, 1, 1, 1, 1, 1],
    best: Array<number>(1000).fill(0),
    verified: Array<number>(1000).fill(0),
    stars: 0,
    achieved: new Date(),
    tutorialActions: 0,
    lastClaim: -1,
    streak: 0,
    missionDay: -1,
    counts: [0, 0, 0],
    claimed: [] as string[],
    settings: settings.parse({
      soundEnabled: true,
      hapticsEnabled: true,
      effectsVolume: 1,
      reducedMotion: false,
      sandPalette: 0,
      analytics: false,
      facebook: false,
    }),
    preferences: preferences.parse({
      rewards: false,
      missions: false,
      social: false,
      updates: false,
      promos: false,
    }),
  };
}
export type Player = ReturnType<typeof fresh> & {
  legacy?: unknown;
  save?: unknown;
  meta?: string;
  providers?: string[];
};
export const users = (db: Db) => db.collection<Player>('users');
export const rows = (db: Db, n: string) => db.collection<Document & { _id: string }>(n);
export const visible = (p: Player) => ({
  publicId: p.publicId,
  displayName: p.displayName,
  avatarId: p.avatarId,
});
export const ranking = { stars: -1, achieved: 1, publicId: 1 } as const;
let pending: Promise<Db> | undefined;
export async function connect() {
  const uri = process.env.HOURGLASS_MONGO_URI,
    dbName = process.env.HOURGLASS_MONGO_DB;
  check(
    uri &&
      dbName &&
      /^[\w-]{1,63}$/.test(dbName) &&
      !['admin', 'config', 'local', 'bynder', 'bingory', 'print3d-hub'].includes(dbName),
    503,
    'DATABASE_UNAVAILABLE',
  );
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 4000, maxPoolSize: 20 });
  try {
    const db = client.db(dbName);
    const mode = process.env.HOURGLASS_STORE_ENV;
    if (mode === 'sandbox' || mode === 'production') {
      const marker = await rows(db, 'gameConfig').findOneAndUpdate(
        { _id: 'store-environment' },
        { $setOnInsert: { mode } },
        { upsert: true, returnDocument: 'after' },
      );
      check(marker?.mode === mode, 503, 'STORE_DATABASE_MISMATCH');
    }
    const rules: Record<string, object> = {
      users: {
        _id: { bsonType: 'string' },
        publicId: { bsonType: 'string' },
        friendCode: { bsonType: 'string' },
        coins: { bsonType: ['int', 'long', 'double'] },
        best: {
          bsonType: 'array',
          minItems: 1000,
          maxItems: 1000,
          items: { minimum: 0, maximum: 3 },
        },
        verified: {
          bsonType: 'array',
          minItems: 1000,
          maxItems: 1000,
          items: { minimum: 0, maximum: 3 },
        },
        stars: { minimum: 0, maximum: 3000 },
        version: { minimum: 0 },
      },
      transactions: {
        uid: { bsonType: 'string' },
        before: { bsonType: ['int', 'long', 'double'] },
        after: { bsonType: ['int', 'long', 'double'] },
        amount: { bsonType: ['int', 'long', 'double'] },
        time: { bsonType: 'date' },
      },
      levelResults: {
        level: { minimum: 1, maximum: 1000 },
        stars: { minimum: 1, maximum: 3 },
        uid: { bsonType: 'string' },
      },
      adminAudit: {
        actor: { bsonType: 'string' },
        reason: { bsonType: 'string' },
        time: { bsonType: 'date' },
      },
      analyticsEvents: {
        uid: { bsonType: 'string' },
        time: { bsonType: 'date' },
        expires: { bsonType: 'date' },
      },
    };
    for (const [collection, properties] of Object.entries(rules)) {
      try {
        await db.createCollection(collection, {
          validator: {
            $jsonSchema: { bsonType: 'object', required: Object.keys(properties), properties },
          },
        });
      } catch (e) {
        if ((e as { code: number }).code !== 48) throw e;
      }
    }

    await users(db).createIndexes([
      { key: { publicId: 1 }, unique: true },
      { key: { friendCode: 1 }, unique: true },
      { key: { meta: 1 }, sparse: true, unique: true },
      { key: { active: 1, eligible: 1, ...ranking } },
    ]);
    for (const n of [
      'transactions',
      'levelResults',
      'purchases',
      'inbox',
      'devices',
      'operations',
      'analyticsEvents',
      'adminAudit',
      'gameConfig',
      'dailyRewards',
      'analyticsDaily',
      'friendships',
      'leaderboardSnapshots',
      'revoked',
      'attempts',
    ]) {
      const c = rows(db, n);
      await c.createIndex({ uid: 1, time: -1 });
      if (
        ['inbox', 'devices', 'analyticsEvents', 'revoked', 'attempts', 'analyticsDaily'].includes(n)
      )
        await c.createIndex({ expires: 1 }, { expireAfterSeconds: 0 });
    }
    await rows(db, 'leaderboardSnapshots').createIndex({ week: 1, ...ranking });
    await rows(db, 'friendships').createIndex({ members: 1, state: 1 });
    await rows(db, 'analyticsEvents').createIndex({ time: 1, name: 1 });
    await rows(db, 'levelResults').createIndex({ uid: 1, level: 1 }, { unique: true });
    return db;
  } catch (e) {
    await client.close();
    throw e;
  }
}
export function database() {
  return (pending ??= connect().catch((e) => {
    pending = undefined;
    throw e;
  }));
}
export type Context = { db: Db; p: Player; session: ClientSession };
export async function atomic<T>(db: Db, work: (session: ClientSession) => Promise<T>) {
  return db.client.withSession((s) =>
    s.withTransaction(() => work(s), {
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
    }),
  );
}
export async function ledger(
  { db, p, session }: Context,
  id: string,
  source: string,
  amount: number,
  item = '',
) {
  const before = p.coins;
  check(
    Number.isSafeInteger(before + amount) &&
      (amount >= 0 || before + amount >= 0 || source === 'refund'),
    409,
    'INSUFFICIENT_FUNDS',
  );
  p.coins += amount;
  await rows(db, 'transactions').insertOne(
    {
      _id: hash(JSON.stringify([p._id, id])),
      uid: p._id,
      operationId: id,
      source,
      type: amount < 0 ? 'debit' : 'credit',
      amount,
      before,
      after: p.coins,
      item,
      time: new Date(),
    },
    { session },
  );
}
