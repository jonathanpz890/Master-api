import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createHourglassRouter } from './router.js';

test('Hourglass profile fails closed without a configured identity project or valid bearer format', async () => {
  const previous = process.env.HOURGLASS_FIREBASE_PROJECT_ID;
  const app = express();
  app.use('/api/v1/hourglass-sand-sort', createHourglassRouter());
  const profile = '/api/v1/hourglass-sand-sort/profile';
  try {
    delete process.env.HOURGLASS_FIREBASE_PROJECT_ID;
    const unavailable = await request(app).get(profile).expect(503);
    assert.equal(unavailable.headers['cache-control'], 'no-store');
    process.env.HOURGLASS_FIREBASE_PROJECT_ID = 'hourglass-test';
    await request(app).get(profile).expect(401);
    await request(app).get(profile).set('Authorization', 'Basic invalid').expect(401);
  } finally {
    if (previous === undefined) delete process.env.HOURGLASS_FIREBASE_PROJECT_ID;
    else process.env.HOURGLASS_FIREBASE_PROJECT_ID = previous;
  }
});

test('Mongo configuration failure leaves public service unavailable without exposing configuration', async () => {
  vi.stubEnv('HOURGLASS_MONGO_URI', '');
  try {
    const app = express();
    app.use(createHourglassRouter());
    await request(app).get('/config').expect(503, { code: 'DATABASE_UNAVAILABLE' });
  } finally {
    vi.unstubAllEnvs();
  }
});
