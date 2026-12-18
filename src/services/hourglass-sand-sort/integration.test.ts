import { deliverVerification } from './verification.js';
import { checkHourglass, getReadiness } from '../../lib/service-readiness.js';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import { createServer } from 'node:http';
import { once } from 'node:events';
import request from 'supertest';
import express from 'express';
import { createHourglassRouter } from './router.js';
import { createApp } from '../../app.js';
import { users, rows, database, fresh, hash } from './model.js';
import { stats } from './analytics.js';
import { clearReward, replay } from './play.js';
import { campaign } from './campaign.js';
import { binding } from './stores.js';
const mocks = vi.hoisted(() => ({ account: '', refund: false }));
vi.mock('@apple/app-store-server-library', () => ({
  Environment: { SANDBOX: 'sandbox' },
  SignedDataVerifier: class {
    async verifyAndDecodeTransaction() {
      return {
        productId: 'pack',
        transactionId: 'txn',
        appAccountToken: mocks.account,
        quantity: 1,
        type: 'Consumable',
        revocationDate: mocks.refund ? 1 : undefined,
      };
    }
  },
}));
vi.mock('firebase-admin/auth', () => ({
  getAuth: () => ({
    getUser: async (uid: string) => ({ email: uid + '@example.com', emailVerified: false }),
    generateEmailVerificationLink: async (email: string) =>
      'https://example.com/verify?user=' + email + '&oobCode=private-code',
    verifyIdToken: async (uid: string, verify: boolean) => {
      if (!verify || uid === 'revoked') throw { code: 'auth/id-token-revoked' };
      return {
        uid,
        aud: 'test',
        iss: 'https://securetoken.google.com/test',
        exp: Date.now() / 1000 + 3600,
        auth_time: Date.now() / 1000,
        email_verified: !['bad', 'retry', 'changed', 'unknown'].includes(uid),
        email: uid === 'changed' ? 'old@example.com' : uid + '@example.com',
        firebase: { sign_in_provider: 'password' },
      };
    },
    deleteUser: async () => undefined,
  }),
}));
let repl: MongoMemoryReplSet;
const app = createServer();
const api = (uid: string) => {
  const send = (method: 'post' | 'get' | 'delete' | 'patch', path: string) =>
    request(app)
      [method]('/api/v1/hourglass-sand-sort' + path)
      .set('Authorization', 'Bearer ' + uid);
  return {
    get: (path: string) => send('get', path),
    post: (path: string) => send('post', path),
    del: (path: string) => send('delete', path),
    patch: (path: string) => send('patch', path),
  };
};
const a = api('alice'),
  b = api('bob');
beforeAll(async () => {
  repl = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  for (const [k, v] of Object.entries({
    HOURGLASS_BRANDED_VERIFICATION: 'false',
    HOURGLASS_FIREBASE_PROJECT_ID: 'test',
    HOURGLASS_MONGO_URI: repl.getUri(),
    HOURGLASS_MONGO_DB: 'hourglass_test',
    HOURGLASS_FIRESTORE_MODE: 'empty',
    HOURGLASS_STORE_ENV: 'sandbox',
    DASHBOARD_KEY: 'x'.repeat(40),
    HOURGLASS_ADMINS: JSON.stringify({
      sender: { digest: hash('test-key'), permissions: ['players', 'inbox'] },
      qa: { digest: hash('secret'), permissions: ['analytics', 'balance'] },
    }),
  }))
    vi.stubEnv(k, v);
  app.on('request', createApp());
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
}, 60000);
afterAll(async () => {
  if (app.listening) await new Promise<void>((resolve) => app.close(() => resolve()));
  if (repl) {
    await (await database()).client.close();
    await repl.stop();
  }
  vi.unstubAllEnvs();
});
test('rejects invalid identities and registers one account under contention', async () => {
  for (const uid of ['bad', 'revoked']) await api(uid).get('/profile').expect(401);
  const results = await Promise.all([a.get('/profile'), a.post('/auth/login')]);
  expect(results.map((r) => r.status)).toEqual([200, 200]);
  expect(Object.keys(results[0]!.body).sort()).toEqual(['displayName', 'id']);
  expect(await users(await database()).countDocuments()).toBe(1);
});
test('migration, stale writes and payout races', async () => {
  const payload = {
    operationId: 'import',
    version: 0,
    levelBestStars: [1],
    levelStars: { 'Hourglass.LevelStars.999': 3 },
    profileJson: '{"schemaVersion":4,"coins":900000}',
  };
  await a.post('/progress/migrate').send(payload).expect(200);
  await a
    .post('/progress/migrate')
    .send({ ...payload, operationId: 'again', version: 1 })
    .expect(409);
  await a
    .post('/progress/sync')
    .send({ operationId: 'sync', tutorialActions: 1, version: 0 })
    .expect(409);
  const r = await Promise.all(
    ['one', 'two'].map((operationId) => a.post('/rewards/daily/claim').send({ operationId })),
  );
  expect(r.map((v) => v.status).sort()).toEqual([200, 409]);
  const data = (await a.get('/progress')).body;
  expect([data.best[999], data.coins, data.stars]).toEqual([3, 150, 0]);
  expect((await b.get('/progress')).body.best[999]).toBe(0);
});
test('stable ties and blocks', async () => {
  const db = await database();
  await users(db).insertMany(
    ['cc', 'aa', 'bb'].map((publicId) => ({
      ...fresh(publicId),
      publicId: publicId.repeat(12),
      best: Array(1000).fill(0).fill(1, 0, 12),
      achieved: new Date(1700000000000),
    })),
  );
  const first = (await a.get('/leaderboard?limit=2').expect(200)).body;
  expect(first.players.map((p: { publicId: string }) => p.publicId.slice(0, 2))).toEqual([
    'aa',
    'bb',
  ]);
  expect(
    (await a.get('/leaderboard?limit=2&cursor=' + first.nextCursor)).body.players[0].rank,
  ).toBe(3);
  const alice = (await a.get('/auth/session')).body,
    bob = (await b.get('/auth/session')).body;
  await b
    .post('/friends/' + alice.publicId + '/block')
    .send({ operationId: 'block' })
    .expect(200);
  await a
    .post('/friends/requests')
    .send({ operationId: 'invite', friendCode: bob.friendCode })
    .expect(409);
  await a.get('/players/' + bob.publicId).expect(404);
});
test('consent, deduplication, scoped admin, overspending', async () => {
  await a
    .patch('/profile/settings')
    .set('Idempotency-Key', 'settings')
    .send({ analytics: true })
    .expect(200);
  const event = {
    eventId: 'id',
    sessionId: 'sid',
    name: 'launch',
    timestamp: new Date().toISOString(),
    version: '1',
    platform: 'ios',
  };
  expect(
    (
      await a
        .post('/analytics/events/batch')
        .send({ events: [event, event] })
        .expect(200)
    ).body.accepted,
  ).toBe(1);
  await a.get('/analytics/overview').expect(401);
  const admin = api('x'.repeat(40));
  const headers = { 'X-Admin-Actor': 'qa', 'X-Admin-Key': 'secret' };
  await admin.post('/admin/suspend').set(headers).send({}).expect(403);
  expect((await admin.get('/analytics/overview').set(headers).expect(200)).body.dau).toBe(1);
  await admin
    .post('/admin/balance')
    .set(headers)
    .send({
      operationId: 'top',
      reason: 'test credit',
      publicId: (await a.get('/auth/session')).body.publicId,
      value: 150,
    })
    .expect(200);
  const results = await Promise.all(
    ['x', 'y'].map((operationId) =>
      a.post('/shop/purchase').send({ operationId, type: 'boost', index: 0 }),
    ),
  );
  expect(results.map((v) => v.status).sort()).toEqual([200, 409]);
  expect(await rows(await database(), 'adminAudit').countDocuments()).toBe(1);
});
test('sandbox purchase is bound, credited and reversed once', async () => {
  for (const [k, v] of Object.entries({
    HOURGLASS_STORE_ENV: 'sandbox',
    HOURGLASS_STORE_PRODUCTS: '{"pack":{"coins":1000,"usdCents":99}}',
    HOURGLASS_APPLE_ROOTS: 'package.json',
    HOURGLASS_APPLE_APP_ID: '123',
    HOURGLASS_APPLE_BUNDLE_ID: 'test',
  }))
    vi.stubEnv(k, v);
  mocks.account = binding((await users(await database()).findOne({ _id: 'bob' }))!).apple;
  const buy = (client: ReturnType<typeof api>) =>
    client.post('/purchases/apple/verify').send({ sku: 'pack', token: 'example-token' });
  await buy(a).expect(403);
  expect((await buy(b).expect(200)).body.credited).toBe(1000);
  expect((await buy(b)).body.credited).toBe(0);
  mocks.refund = true;
  expect((await buy(b)).body.credited).toBe(-1000);
  expect((await buy(b)).body.credited).toBe(0);
});
test('campaign, rejection and aggregates', () => {
  expect(campaign).toHaveLength(1000);
  expect(() => replay(1, [[0, -1]], 2)).toThrow('UNSOLVED');
  expect(clearReward(100, 3, 0)).toBe(2600);
  expect(clearReward(100, 3, 3)).toBe(0);
  const events = ['level_start', 'level_start', 'level_win'].map((name) => ({
    name,
    uid: 'a',
    properties: { seconds: 9 },
  }));
  expect(stats(events)).toMatchObject({
    attempts: 2,
    firstTryRate: 0,
    medianSeconds: 9,
    completionRate: 1,
  });
});
test('replays authored board and commits only one reward', async () => {
  const client = api('solver');
  const { attemptId } = (
    await client.post('/levels/1/start').send({ operationId: 'start' }).expect(200)
  ).body;
  await rows(await database(), 'attempts').updateOne(
    { _id: attemptId },
    { $set: { time: new Date(Date.now() - 20000) } },
  );
  const actions = [
    [0, 1],
    [2, 0],
    [0, 3],
    [0, 2],
    [1, 0],
    [1, 2],
    [0, 1],
    [1, -1],
    [1, 2],
    [1, 0],
    [1, 3],
    [0, 1],
    [2, 0],
    [2, 1],
    [0, 2],
  ];
  expect(replay(1, actions as [number, number][], 20).stars).toBe(3);
  const result = await client
    .post('/levels/1/complete')
    .send({ attemptId, operationId: 'finish', actions })
    .expect(200);
  expect(result.body.reward).toBe(100);
  await client
    .post('/levels/1/complete')
    .send({ attemptId, operationId: 'repeat', actions })
    .expect(409);
  expect((await client.get('/leaderboard/weekly')).body.currentPlayer.stars).toBe(3);
});
test('deletion removes associated data', async () => {
  await a.del('/auth/account').expect(204);
  for (const n of ['operations', 'analyticsEvents', 'transactions'])
    expect(await rows(await database(), n).countDocuments({ uid: 'alice' })).toBe(0);
  expect(await users(await database()).findOne({ _id: 'alice' })).toBeNull();
});

test('logout and provider outages fail closed', async () => {
  const client = api('session');
  await client.post('/auth/logout').expect(204);
  await client.get('/profile').expect(401);
  await client.del('/auth/account').expect(401);
  await b.post('/friends/facebook/sync').send({ accessToken: 'test-unavailable' }).expect(503);
  await b
    .post('/rewards/advertisement/claim')
    .send({ operationId: 'ad', proof: 'test', signature: 'test' })
    .expect(503);
});

test('dashboard mount isolates player and administrator access', async () => {
  const path = '/dashboard/api/hourglass-sand-sort';
  await request(app)
    .get(path + '/admin/audit')
    .set('Authorization', 'Bearer bob')
    .expect(401);
  await request(app)
    .get(path + '/analytics/overview')
    .set({
      Authorization: 'Bearer ' + 'x'.repeat(40),
      'X-Admin-Actor': 'qa',
      'X-Admin-Key': 'secret',
    })
    .expect(200);
  await request(app)
    .get(path + '/profile')
    .set('Authorization', 'Bearer ' + 'x'.repeat(40))
    .expect(404);
});

test('device rotation, preferences, claims and social ownership', async () => {
  const x = api('first'),
    y = api('second'),
    z = api('third');
  const friendCode = (await y.get('/auth/session')).body.friendCode;
  const invite = (
    await x.post('/friends/requests').send({ friendCode, operationId: 'invite' }).expect(200)
  ).body;
  await z
    .post('/friends/requests/' + invite.id + '/accept')
    .send({ operationId: 'steal' })
    .expect(404);
  await y
    .post('/friends/requests/' + invite.id + '/accept')
    .send({ operationId: 'accept' })
    .expect(200);
  expect((await x.get('/friends')).body.players).toHaveLength(1);
  for (const i of [1, 2])
    await x
      .post('/devices/register')
      .send({
        operationId: 'register' + i,
        deviceId: 'phone',
        platform: 'ios',
        token: 'device-test-token-long-' + i,
      })
      .expect(200);
  expect(await rows(await database(), 'devices').countDocuments({ uid: 'first' })).toBe(1);
  await x
    .patch('/notifications/preferences')
    .set('Idempotency-Key', 'prefs')
    .send({ social: true })
    .expect(200);
  expect((await x.get('/notifications/preferences')).body.social).toBe(true);
  await rows(await database(), 'inbox').insertOne({
    _id: 'gift',
    uid: 'first',
    reward: 100,
    expires: new Date(Date.now() + 60000),
  });
  await y.post('/inbox/gift/claim').send({ operationId: 'stealGift' }).expect(409);
  await x.post('/inbox/gift/claim').send({ operationId: 'claim' }).expect(200);
  await x.post('/inbox/gift/claim').send({ operationId: 'reclaim' }).expect(409);
});
test('guest events need consent and cannot supply account identity', async () => {
  const url = '/api/v1/hourglass-sand-sort/analytics/events';
  const e = {
    name: 'launch',
    sessionId: 'session',
    eventId: 'guest',
    timestamp: new Date().toISOString(),
    platform: 'ios',
    version: '1',
  };
  const guest = () =>
    request(app).post(url).set('X-Guest-Id', '6a482e48-a22c-40bc-947b-48783729fc27');
  await guest().send(e).expect(403);
  await guest()
    .set('X-Analytics-Consent', 'true')
    .send({ ...e, uid: 'bob' })
    .expect(400);
  await guest().set('X-Analytics-Consent', 'true').send(e).expect(200);
});

test('Hourglass readiness reports missing configuration and recovers', async () => {
  const app = createApp({ getReadiness });
  const previous = process.env.HOURGLASS_FIREBASE_PROJECT_ID!;
  try {
    delete process.env.HOURGLASS_FIREBASE_PROJECT_ID;
    await checkHourglass();
    const health = await request(app).get('/health/ready').expect(200);
    expect(health.body.services.hourglassSandSort.state).toBe('failed');
    await request(app).get('/api/v1').expect(200);
  } finally {
    process.env.HOURGLASS_FIREBASE_PROJECT_ID = previous;
  }
  await checkHourglass();
  expect(getReadiness().services.hourglassSandSort.state).toBe('ready');
});
test('dashboard sends one audited message only to the selected player', async () => {
  const path = '/dashboard/api/hourglass-sand-sort/admin/';
  const headers = {
    Authorization: 'Bearer ' + 'x'.repeat(40),
    'X-Admin-Actor': 'sender',
    'X-Admin-Key': 'test-key',
  };
  const recipient = api('recipient');
  const { publicId: id, friendCode } = (await recipient.get('/auth/session').expect(200)).body;
  const result = await request(app)
    .get(path + 'players')
    .query({ q: friendCode })
    .set(headers)
    .expect(200);
  expect(result.body[0].publicId).toBe(id);
  const payload = {
    publicId: id,
    reason: 'Support',
    operationId: 'welcome',
    value: { text: 'Welcome', type: 'announcement', reward: 0, days: 7 },
  };
  const send = () =>
    request(app)
      .post(path + 'inbox')
      .set(headers)
      .send(payload);
  await send().set('X-Admin-Actor', 'qa').set('X-Admin-Key', 'secret').expect(403);
  const first = await send().expect(200);
  expect((await send().expect(200)).body).toEqual(first.body);
  expect(
    (await recipient.get('/inbox').expect(200)).body.filter(
      (entry: { type: string }) => entry.type === 'announcement',
    ),
  ).toEqual([expect.objectContaining({ _id: first.body.messageId, text: 'Welcome', read: false })]);
  expect(
    (await api('other').get('/inbox').expect(200)).body.filter(
      (entry: { type: string }) => entry.type === 'announcement',
    ),
  ).toEqual([]);
  expect(
    await rows(await database(), 'adminAudit').countDocuments({ _id: first.body.messageId }),
  ).toBe(1);
});

test('verification opt-in, duplicate suppression, send-only Gmail transport and private dashboard history', async () => {
  const gateway = createApp();
  const mailClient = (uid: string) => ({
    get: (path: string) =>
      request(gateway)
        .get('/api/v1/hourglass-sand-sort' + path)
        .set('Authorization', 'Bearer ' + uid),
    post: (path: string) =>
      request(gateway)
        .post('/api/v1/hourglass-sand-sort' + path)
        .set('Authorization', 'Bearer ' + uid),
  });
  const path = '/auth/verification';
  const client = mailClient('bad');
  const db = await database();
  const queue = rows(db, 'verificationMail');
  expect((await client.get('/config/version').expect(200)).body.brandedVerification).toBe(false);
  expect((await client.post(path).expect(503)).body.code).toBe('BRANDED_MAIL_DISABLED');
  const calls = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ access_token: 'mock', expires_in: 3600 }))
    .mockResolvedValueOnce(Response.json({ id: 'sent' }));
  vi.stubGlobal('fetch', calls);
  try {
    for (const [k, v] of Object.entries({
      HOURGLASS_BRANDED_VERIFICATION: 'true',
      HOURGLASS_MAIL_FROM: 'game@example.com',
      MAIL_GOOGLE_CLIENT_ID: 'unit.apps.googleusercontent.com',
      MAIL_GOOGLE_CLIENT_SECRET: 'mock',
      MAIL_GOOGLE_REFRESH_TOKEN: 'test-refresh',
    }))
      vi.stubEnv(k, v);
    expect((await client.get('/config/version').expect(200)).body.brandedVerification).toBe(true);
    await mailClient('revoked').post(path).expect(401);
    await mailClient('bob').post(path).expect(403);
    await client.get('/profile').expect(401);
    const send = () =>
      client.post(path).set('Accept-Language', 'he').send({ to: 'other@example.com' });
    const result = await Promise.all([send(), send()]);
    expect(result.map((r) => r.status).sort()).toEqual([202, 429]);
    expect(await queue.countDocuments()).toBe(1);
    expect(JSON.stringify(await queue.findOne())).not.toMatch(/@|oobCode|private-code/);
    await Promise.all([deliverVerification(), deliverVerification()]);
    expect(calls).toHaveBeenCalledTimes(2);
    const [url, options] = calls.mock.calls[1]!;
    expect(url).toBe('https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
    const mime = Buffer.from(JSON.parse(options.body).raw, 'base64url').toString();
    expect(mime).toContain('To: bad@example.com');
    expect(mime).not.toContain('other@example.com');
    const html = Buffer.from(
      mime.split('text/html')[1]!.split('\r\n\r\n')[1]!.split('\r\n--')[0]!,
      'base64',
    ).toString();
    expect(html).toContain('dir="rtl"');
    expect(html).toContain('&amp;oobCode=private-code');
    expect(await queue.countDocuments({ state: 'accepted' })).toBe(1);
    const history = '/dashboard/api/hourglass-sand-sort/mail-history';
    await request(app).get(history).expect(401);
    const report = await request(app)
      .get(history)
      .set('Authorization', 'Bearer ' + 'x'.repeat(40))
      .expect(200);
    expect(report.body.history[0].state).toBe('accepted');
    expect(report.text).not.toMatch(/uid|addressHash|@|private-code/);
    await mailClient('changed').post(path).expect(202);
    await deliverVerification();
    expect(await queue.countDocuments({ state: 'skipped' })).toBe(1);
    calls
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValueOnce(Response.json({ id: 'retry' }));
    await mailClient('retry').post(path).expect(202);
    await deliverVerification();
    expect(await queue.countDocuments({ state: 'queued' })).toBe(1);
    await queue.updateOne({ uid: 'retry' }, { $set: { due: new Date(0) } });
    await deliverVerification();
    expect(await queue.countDocuments({ state: 'accepted', attempts: 2 })).toBe(1);
    calls.mockRejectedValueOnce(new Error('timeout'));
    await mailClient('unknown').post(path).expect(202);
    await deliverVerification();
    expect(await queue.countDocuments({ state: 'uncertain' })).toBe(1);
    expect(await deliverVerification()).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    vi.stubEnv('HOURGLASS_BRANDED_VERIFICATION', 'false');
  }
});

test('campaign rank includes migrated players and sorts by level before stars across pages', async () => {
  const db = await database();
  // Isolate the router's per-IP budget from the rest of this suite.
  const board = express().use(express.json(), createHourglassRouter());
  const me = {
    get: (path: string) => request(board).get(path).set('Authorization', 'Bearer rank-test'),
  };
  await request(board).get('/leaderboard').expect(401);
  await me.get('/leaderboard?limit=101').expect(400);
  const id = (await me.get('/auth/session').expect(200)).body.publicId;
  const best = (n: number, v: number) => Array(1000).fill(0).fill(v, 0, n);
  await users(db).updateOne({ publicId: id }, { $set: { best: best(13, 1), stars: 0 } });
  await users(db).insertMany([
    { ...fresh('higher-stars'), best: best(13, 2) },
    { ...fresh('lower-level'), best: best(12, 3) },
    { ...fresh('below-cutoff'), best: best(11, 3), stars: 33 },
    { ...fresh('excluded'), best: best(20, 3), eligible: false },
  ]);
  expect((await me.get('/leaderboard/weekly').expect(200)).body.currentPlayer).toBeNull();
  const page = (await me.get('/leaderboard?limit=1').expect(200)).body;
  await me.get('/leaderboard/friends?cursor=' + page.nextCursor).expect(400);
  await me.get('/leaderboard/weekly?cursor=' + page.nextCursor).expect(400);
  await me.get('/leaderboard?cursor=invalid').expect(400);
  expect(page.players[0]).toMatchObject({ level: 14, stars: 26, rank: 1 });
  expect(page.currentPlayer).toMatchObject({ publicId: id, level: 14, stars: 13, rank: 2 });
  const next = (await me.get('/leaderboard?limit=2&cursor=' + page.nextCursor).expect(200)).body;
  expect(next.players[0]).toMatchObject({ isCurrentPlayer: true, rank: 2 });
  expect(next.players[1]).toMatchObject({ level: 13, stars: 36, rank: 3 });
  expect((await me.get('/leaderboard/friends').expect(200)).body.players).toMatchObject([
    { publicId: id },
  ]);
});
