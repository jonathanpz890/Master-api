import { createServer } from 'node:http';
import { Duplex } from 'node:stream';
import type { Socket } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { resources, parseEdit } from './records.js';
import { catalog } from './catalog.js';

const key = 'test-only'.repeat(5);
afterEach(() => vi.unstubAllEnvs());
// Exercise Express and Node's real HTTP parser without opening a network port.
function client(site?: string) {
  const server = createServer(createApp());
  return (path: string, body?: object, bearer = key) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      let response = '';
      const socket = new Duplex({
        read() {},
        write(chunk, _encoding, done) {
          response += chunk.toString();
          done();
        },
      });
      Object.assign(socket, { remoteAddress: '127.0.0.1' });
      socket.on('error', reject);
      socket.on('finish', () =>
        resolve({
          status: Number(response.split(' ')[1]),
          text: response.split('\r\n\r\n').slice(1).join('\r\n\r\n'),
        }),
      );
      server.emit('connection', socket as Socket);
      const data = body ? JSON.stringify(body) : '';
      socket.push(
        [
          (body ? 'PATCH' : 'GET') + ' ' + path + ' HTTP/1.1',
          'Host: localhost',
          ...(site ? ['Origin: https://console.example', 'Sec-Fetch-Site: ' + site] : []),
          'Connection: close',
          'Authorization: Bearer ' + bearer,
          'Content-Type: application/json',
          'Content-Length: ' + Buffer.byteLength(data),
          '',
          data,
        ].join('\r\n'),
      );
    });
}
it('serves a public shell and locks the API without a strong operator key', async () => {
  vi.stubEnv('DASHBOARD_KEY', '');
  const send = client();
  expect((await send('/dashboard/')).text).toContain('Sign in to Atrium');
  expect((await send('/dashboard/api/overview')).status).toBe(503);
  vi.stubEnv('DASHBOARD_KEY', key);
  expect((await send('/dashboard/api/overview', undefined, 'bad')).status).toBe(401);
  expect((await send('/dashboard/api/bynder/User', undefined, 'bad')).status).toBe(401);
  expect(
    (await send('/dashboard/api/bynder/access', { route: null, paused: true }, 'bad')).status,
  ).toBe(401);
  expect((await send('/dashboard/api/bynder/constructor')).status).toBe(404);
});
it('pauses only the selected endpoint and records templates without query or path values', async () => {
  vi.stubEnv('DASHBOARD_KEY', key);
  const send = client();
  const path = '/dashboard/api/langory/access';
  const route = catalog.langory[0];
  expect((await send(path, { route, paused: true })).status).toBe(200);
  expect((await send('/api/v1/langory/dictionary/en/privateword?x=secretvalue')).status).toBe(503);
  expect((await send('/api/v1/langory/other')).status).toBe(404);
  expect((await send('/health')).status).toBe(200);
  const overview = await send('/dashboard/api/overview');
  expect(overview.status).toBe(200);
  expect(overview.text).not.toMatch(/privateword|secretvalue|test-only/);
  const data = JSON.parse(overview.text);
  expect(data.services).toHaveLength(5);
  expect(data.recent[1]).toMatchObject({ route, status: 503 });
  expect((await send(path, { route, paused: false })).status).toBe(200);
  expect((await send('/api/v1/langory/dictionary/english/word')).status).toBe(400);
});
it('allows typed preferences and rejects credentials, nested updates and read-only edits', () => {
  const user = resources.bynder.User!;
  expect(
    parseEdit(user, {
      'settings.general.gradients': false,
      'settings.general.mode': 'dark',
    }).success,
  ).toBe(true);
  for (const body of [
    { password: 'new' },
    { username: { $ne: null } },
    { settings: {} },
    { 'settings.general.weekStart': 7 },
    { apiToken: 'x' },
    {},
  ]) {
    expect(parseEdit(user, body).success).toBe(false);
  }
  expect(parseEdit(resources.bynder.Note!, { content: 'changed' }).success).toBe(false);
  expect(parseEdit(resources.blueprint.Order!, { status: 'shipped' }).success).toBe(true);
  expect(parseEdit(resources.bingory.BingoSession!, { visibility: 'everyone' }).success).toBe(
    false,
  );
});

it('updates live limits and preserves explicit dictionary options', async () => {
  vi.stubEnv('DASHBOARD_KEY', key);
  const fetcher = vi.fn(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetcher);
  try {
    const send = client();
    const path = '/dashboard/api/runtime';
    expect((await send(path, { limit: -1 })).status).toBe(400);
    expect((await send(path, { translations: false, limit: 2 })).status).toBe(200);
    const word = '/api/v1/langory/dictionary/en/example';
    expect((await send(word)).status).toBe(200);
    expect(fetcher).toHaveBeenCalledWith(
      expect.objectContaining({ search: '?translations=false' }),
    );
    expect((await send(word + '?translations=true')).status).toBe(200);
    expect(fetcher).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: '?translations=true' }),
    );
    expect((await send(word)).status).toBe(429);
    expect((await send(path, { limit: 20 })).status).toBe(200);
    expect((await send(word)).status).toBe(200);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('permits dashboard requests from the API itself and rejects other origins', async () => {
  vi.stubEnv('DASHBOARD_KEY', key);
  expect((await client('same-origin')('/dashboard/api/overview')).status).toBe(200);
  expect((await client('cross-site')('/dashboard/api/overview')).status).toBe(403);
});

it('keeps concurrent failures separate and restricts details to the dashboard key', async () => {
  vi.stubEnv('DASHBOARD_KEY', key);
  const send = client();
  vi.stubGlobal('fetch', async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    throw new Error('Upstream failed Bearer testcredential');
  });
  try {
    await Promise.all([
      send('/api/v1/langory/dictionary/en/privateword?translations=true'),
      send('/api/v1/langory/dictionary/invalid/privateword'),
    ]);
    const summary = await send('/dashboard/api/overview');
    expect(summary.text).not.toMatch(
      /Upstream failed|privateword|testcredential|HTTP request received/,
    );
    const recent = JSON.parse(summary.text).recent;
    expect(recent).toHaveLength(2);
    expect(recent[0].traceId).not.toBe(recent[1].traceId);
    for (const row of recent) {
      const url = '/dashboard/api/requests/' + row.traceId;
      expect((await send(url, undefined, 'wrong')).status).toBe(401);
      const response = await send(url);
      expect(response.status).toBe(200);
      expect(response.text).not.toMatch(/privateword|testcredential|test-only/);
      const { trace, requestId } = JSON.parse(response.text);
      expect(requestId).toBe(row.requestId);
      expect(trace.entries).toHaveLength(row.logCount);
      expect(trace.entries[0].message).toBe('HTTP request received');
      expect(trace.entries.at(-1).details.statusCode).toBe(row.status);
      if (row.status === 500) {
        expect(response.text).toContain('Upstream failed');
        expect(response.text).toContain('stack');
        expect(response.text).not.toContain('Request validation failed');
      } else {
        expect(row.code).toBe('VALIDATION_ERROR');
        expect(response.text).toContain('Request validation failed');
        expect(response.text).not.toContain('Upstream failed');
      }
    }
    expect((await send('/dashboard/api/requests/expired')).status).toBe(404);
  } finally {
    vi.unstubAllGlobals();
  }
});
it('shows the Hourglass 503 code and diagnostics for a failed session', async () => {
  vi.stubEnv('DASHBOARD_KEY', key);
  vi.stubEnv('HOURGLASS_FIREBASE_PROJECT_ID', '');
  const send = client();
  expect((await send('/api/v1/hourglass-sand-sort/auth/session')).status).toBe(503);
  const [row] = JSON.parse((await send('/dashboard/api/overview')).text).recent;
  expect(row.code).toBe('HOURGLASS_AUTH_UNAVAILABLE');
  const detail = await send('/dashboard/api/requests/' + row.traceId);
  expect(detail.text).toContain('Hourglass request failed');
  expect(detail.text).toContain('stack');
  expect(detail.text).not.toContain('test-only');
});

it('bounds retained logs and keeps only safe diagnostic fields', async () => {
  const { newTrace, requestLogs } = await import('../lib/request-logs.js');
  const { channel } = await import('node:diagnostics_channel');
  const sink = channel('atrium.request.log');
  const trace = newTrace();
  requestLogs.run(trace, () => {
    sink.publish({ level: 'info', message: 'Start' });
    sink.publish({
      level: 'error',
      message: 'Service failed',
      metadata: {
        error: new Error(
          'Failed to connect to mongodb://operator:sensitiveTestMarker@localhost/db',
        ),
        password: 'sensitiveTestMarker',
        query: 'sensitiveTestMarker',
        body: { value: 'sensitiveTestMarker' },
        cookie: 'sensitiveTestMarker',
        headers: { authorization: 'sensitiveTestMarker' },
      },
    });
    sink.publish({
      level: 'error',
      message: 'Authorization: Bearer sensitiveTestMarker',
      metadata: new Error('Service error\nsensitiveTestMarker'),
    });
    for (let i = 0; i < 49; i++) sink.publish({ level: 'info', message: 'Step ' + i });
  });
  expect(trace.entries).toHaveLength(40);
  expect(trace.dropped).toBe(12);
  expect(trace.entries[0].message).toBe('Start');
  expect(trace.entries[1].message).toBe('Service failed');
  expect(trace.entries.at(-1).message).toBe('Step 48');
  expect(JSON.stringify(trace)).not.toContain('sensitiveTestMarker');
});
