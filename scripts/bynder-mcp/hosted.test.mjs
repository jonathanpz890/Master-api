import test from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server-core';
import mongoose from 'mongoose-bynder';
import express from 'express';
import request from 'supertest';
import { check } from './check.mjs';
import { random } from '../../src/services/bynder/mcp/auth.js';

test('hosted consent requires a Bynder session and retains the correct account after restart', async () => {
  const mongo = await MongoMemoryServer.create();
  try {
    process.env.BYNDER_GEMINI_API_KEY = '';
    process.env.BYNDER_MONGO_URI = mongo.getUri();
    process.env.BYNDER_SESSION_SECRET = random();
    process.env.BYNDER_GOOGLE_CLIENT_ID = 'test';
    process.env.BYNDER_GOOGLE_CLIENT_SECRET = random();
    const { createBynderSession, initializeBynder } =
      await import('../../src/services/bynder/router.ts');
    const { hosted, grantStorage } = await import('../../src/services/bynder/mcp/hosted.js');
    await initializeBynder();
    const { mountBynderMcp } = await import('../../src/routes/bynder-mcp.ts');
    process.env.BYNDER_MCP_ORIGIN = 'https://bynder.example.org';
    const gateway = express();
    mountBynderMcp(gateway);
    const probe = (path) => request(gateway).get(path).set('Host', 'bynder.example.org');
    await probe('/api/v1/bynder/mcp').expect(401);
    await request(gateway).get('/api/v1/bynder/mcp').set('Host', 'wrong.example.org').expect(403);
    for (const path of ['/mcp', '/authorize', '/token', '/register', '/revoke'])
      await probe(path).expect(404);
    await probe('/unrelated').expect(404);
    const discovery = await probe('/.well-known/oauth-protected-resource/api/v1/bynder/mcp').expect(200);
    assert.equal(discovery.body.resource, process.env.BYNDER_MCP_ORIGIN + '/api/v1/bynder/mcp');
    process.env.NODE_ENV = 'development';
    process.env.BYNDER_MCP_ORIGIN = 'http://localhost:3000/api/v1/bynder';
    const local = express();
    mountBynderMcp(local);
    await request(local).get('/api/v1/bynder/mcp').set('Host', 'localhost:3000').expect(401);
    const metadata = await request(local)
      .get('/.well-known/oauth-protected-resource/api/v1/bynder/mcp')
      .set('Host', 'localhost:3000')
      .expect(200);
    assert.equal(metadata.body.resource, 'http://localhost:3000/api/v1/bynder/mcp');
    const { mcpOrigin } = await import('../../src/config/bynder-mcp.ts');
    process.env.NODE_ENV = 'production';
    assert.equal(mcpOrigin(), null);
    process.env.NODE_ENV = 'development';
    process.env.BYNDER_MCP_ORIGIN = 'http://bynder.example.org';
    assert.equal(mcpOrigin(), null);
    process.env.BYNDER_MCP_ORIGIN = 'https://bynder.example.org';
    const owner = new mongoose.Types.ObjectId();
    const db = mongoose.connection.db;
    await db.collection('users').insertOne({ _id: owner });
    const app = express();
    app.use(await createBynderSession());
    app.get('/api/v1/bynder/test', (req, res) => {
      req.session.passport = { user: { service: 'bynder', id: String(owner) } };
      res.sendStatus(200);
    });
    const login = await request(app).get('/api/v1/bynder/test');
    const cookie = login.headers['set-cookie'][0].split(';')[0];
    const passport = (await import('passport')).default;
    const auth = (await import('../../src/services/bynder/routes/auth.ts')).default;
    app.use(passport.initialize());
    app.use('/api/v1/bynder/auth', auth);
    app.get('/api/v1/bynder/start', (req, res) => {
      req.session.mcpLogin = { state: 'bynder-mcp.' + random(), requestId: 'pending', expires: Date.now() + 60000 };
      res.sendStatus(200);
    });
    const browser = request.agent(app);
    await browser.get('/api/v1/bynder/start').expect(200);
    const start = await browser.get('/api/v1/bynder/auth/mcp-google').expect(302);
    const google = new URL(start.headers.location);
    assert.equal(google.hostname, 'accounts.google.com');
    const state = google.searchParams.get('state');
    assert.match(state, /^bynder-mcp[.]/);
    const callback = '/api/v1/bynder/auth/google/callback?code=test&state=' + state;
    await request(app).get(callback).expect(403);
    await browser.get(callback + 'invalid').expect(403);
    const original = passport.authenticate;
    try {
      passport.authenticate = (_, done) => () => done(null, { id: String(owner), googleId: 'test' });
      await browser.get(callback).expect(303).expect('Location', '/api/v1/bynder/mcp/resume');
      await browser.get(callback).expect(403);
    } finally {
      passport.authenticate = original;
    }
    const { connectionStatus } = await import('../../src/services/bynder/mcp/connection.js');
    const status = async (id) => {
      const api = express();
      api.get('/', (req, res) => {
        req.user = { _id: id };
        return connectionStatus(req, res);
      });
      return (await request(api).get('/').expect(200)).body;
    };
    assert.equal((await status(owner)).connected, false);
    await check(
      null,
      async (client, origin) => {
        // The SDK client uses HTTP loopback. Exercise Settings on a separate HTTPS origin.
        assert.ok(
          await db
            .collection('bynder_mcp_oauth')
            .findOne({ origin, owner: String(owner), namespace: 'refresh' }),
        );
        const grants = await grantStorage(db, process.env.BYNDER_MCP_ORIGIN);
        const access = grants('access');
        await access.set('test-token', { extra: { owner: String(owner) } }, 3600);
        assert.equal((await status(owner)).connected, true);
        assert.equal((await status(new mongoose.Types.ObjectId())).connected, false);
        await access.drop('test-token');
        assert.equal((await status(owner)).connected, false);
        const trip = { userId: owner, title: 'Test trip', type: 'Trip', status: 'active', items: [] };
        const { insertedId } = await db.collection('plans').insertOne(trip);
        const task = await client.callTool({
          name: 'add_plan_task',
          arguments: { planId: String(insertedId), title: 'Test task' },
        });
        assert.ok(task.structuredContent?.result?.id);
        const updated = await db.collection('plans').findOne({ _id: insertedId });
        assert.equal(updated.items[0].title, 'Test task');
        const saved = await client.callTool({
          name: 'create_note',
          arguments: { title: 'Hosted test', content: 'Hello' },
        });
        assert.ok(saved.structuredContent?.result?.id);
        const note = await db.collection('notes').findOne({ title: 'Hosted test' });
        assert.equal(String(note.userId), String(owner));
      },
      { cookie, create: hosted },
    );
  } finally {
    await mongoose.disconnect();
    await mongo.stop();
  }
});
