import { URLSearchParams } from 'node:url';
import { URL } from 'node:url';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { random, digest } from '../../src/services/bynder/mcp/auth.js';
import { application } from '../../src/services/bynder/mcp/server.js';
import { createServer } from 'node:http';

export async function check(store, run, hosted) {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const pairing = random();
  let used = false;
  const create = async () =>
    hosted
      ? hosted.create(origin)
      : application(origin, store, (code) => {
          if (used || code !== pairing) return false;
          used = true;
          return true;
        });
  server.on('request', await create());
  const resource = origin + '/api/v1/bynder/mcp';
  const client = new Client({ name: 'bynder-check', version: '1' });
  try {
    const rejected = await fetch(resource);
    assert.equal(rejected.status, 401);
    assert.match(rejected.headers.get('www-authenticate'), /resource_metadata/);
    const metadata = await (
      await fetch(origin + '/.well-known/oauth-protected-resource/api/v1/bynder/mcp')
    ).json();
    assert.equal(metadata.resource, resource);
    const issuer = new URL(metadata.authorization_servers[0]);
    assert.equal(issuer.href, resource + '/oauth');
    const oauth = await (
      await fetch(origin + '/.well-known/oauth-authorization-server' + issuer.pathname)
    ).json();
    assert.equal(oauth.token_endpoint, issuer.href + '/token');
    const redirect_uri = 'https://chatgpt.com/connector/oauth/bynder-test';
    const register = (uri) =>
      fetch(oauth.registration_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Bynder test',
          redirect_uris: [uri],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
        }),
      });
    assert.equal((await register('https://example.org/callback')).status, 400);
    const { client_id } = await (await register(redirect_uri)).json();
    assert.ok(client_id);
    const code_verifier = random();
    const authorize = new URLSearchParams({
      client_id,
      redirect_uri,
      response_type: 'code',
      resource,
      scope: 'bynder',
      state: 'test-state',
      code_challenge_method: 'S256',
      code_challenge: digest(code_verifier).toString('base64url'),
    });
    const authorizationUrl = oauth.authorization_endpoint + '?' + authorize;
    const checkLogin = (response) => {
      assert.equal(response.status, 303);
      assert.equal(response.headers.get('location'), '/api/v1/bynder/auth/mcp-google');
      assert.match(response.headers.get('set-cookie'), /bynder.sid=/);
    };
    if (hosted) checkLogin(await fetch(authorizationUrl, { redirect: 'manual' }));
    const consent = await fetch(authorizationUrl, {
      redirect: 'manual',
      headers: hosted ? { cookie: hosted.cookie } : {},
    });
    assert.equal(consent.headers.get('referrer-policy'), 'strict-origin');
    const html = await consent.text();
    const requestId = html.match(/name="requestId" value="([^"]+)"/)?.[1];
    assert.ok(requestId, 'authorization prompt');
    const post = (path, data, cookie, source = origin) =>
      fetch(origin + path, {
        method: 'POST',
        headers: { origin: source, ...(cookie ? { cookie } : {}) },
        body: new URLSearchParams(data),
        redirect: 'manual',
      });
    const approve = '/api/v1/bynder/mcp/approve';
    const missing = await post(approve, { requestId, code: 'wrong' });
    if (hosted) checkLogin(missing);
    else assert.equal(missing.status, 403);
    for (const source of ['null', 'https://other.example']) {
      const blocked = await post(approve, { requestId, code: pairing }, hosted?.cookie, source);
      assert.equal(blocked.status, 403);
      assert.match(await blocked.text(), /verify the approval page/);
    }
    const approval = await post(approve, { requestId, code: pairing }, hosted?.cookie);
    assert.equal(approval.status, 303);
    const url = new URL(approval.headers.get('location'));
    assert.equal(url.searchParams.get('state'), 'test-state');
    const fields = {
      grant_type: 'authorization_code',
      client_id,
      code: url.searchParams.get('code'),
      code_verifier,
      redirect_uri,
      resource,
    };
    assert.equal(
      (await post('/api/v1/bynder/mcp/oauth/token', { ...fields, code_verifier: random() })).status,
      400,
    );
    const tokens = await (await post('/api/v1/bynder/mcp/oauth/token', fields)).json();
    assert.ok(tokens.access_token, 'token exchange');
    assert.equal((await post('/api/v1/bynder/mcp/oauth/token', fields)).status, 400);
    if (hosted) {
      server.removeAllListeners('request');
      server.on('request', await create());
    }
    const refresh = {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id,
      resource,
    };
    const next = await (await post('/api/v1/bynder/mcp/oauth/token', refresh)).json();
    assert.ok(next.access_token);
    assert.equal((await post('/api/v1/bynder/mcp/oauth/token', refresh)).status, 400);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(resource), {
        requestInit: { headers: { Authorization: 'Bearer ' + next.access_token } },
      }),
    );
    const { tools } = await client.listTools();
    assert.equal(tools.length, 8);
    assert.equal(tools.find((t) => t.name === 'create_note').annotations.readOnlyHint, false);
    await run(client, origin);
  } finally {
    await client.close();
    server.closeAllConnections();
    server.close();
  }
}
