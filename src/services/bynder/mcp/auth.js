import { URL } from 'node:url';
import { randomBytes, createHash } from 'node:crypto';
import {
  InvalidGrantError,
  InvalidTokenError,
  InvalidClientMetadataError,
  InvalidScopeError,
  InvalidTargetError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { rateLimit } from 'express-rate-limit';

export const random = () => randomBytes(32).toString('base64url');
export const digest = (s) => createHash('sha256').update(s).digest();
const key = (s) => digest(s).toString('hex');
const scope = 'bynder';
const callback =
  /^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]+)$/;
function cache() {
  const items = new Map();
  return {
    get(id) {
      const entry = items.get(key(id));
      if (entry?.expires > Date.now()) return entry.value;
    },
    take(id) {
      const value = this.get(id);
      this.drop(id);
      return value;
    },
    drop(id) {
      items.delete(key(id));
    },
    set(id, value, seconds) {
      for (const [k, v] of items) if (v.expires <= Date.now()) items.delete(k);
      if (items.size >= 1000) throw new InvalidGrantError();
      items.set(key(id), { value, expires: Date.now() + seconds * 1000 });
    },
  };
}
export function protect(app, origin, verifyPairing, storage = cache, hosted = false) {
  const clients = storage('clients'),
    requests = storage('requests'),
    codes = storage('codes'),
    access = storage('access'),
    refresh = storage('refresh');
  const resource = new URL('/api/v1/bynder/mcp', origin);
  function validate(target, scopes) {
    if (target && target.href !== resource.href) throw new InvalidTargetError();
    if (scopes?.some((s) => s !== scope && s !== 'offline_access')) throw new InvalidScopeError();
  }
  async function issue(clientId, owner) {
    const token = random(),
      next = random();
    await access.set(
      token,
      { clientId, extra: { owner }, expiresAt: Math.floor(Date.now() / 1000) + 3600 },
      3600,
    );
    await clients.extend?.(clientId, 2592000 + 3600);
    await refresh.set(next, { clientId, owner }, 2592000);
    return {
      access_token: token,
      token_type: 'Bearer',
      expires_in: 3600,
      refresh_token: next,
      scope,
    };
  }
  async function grant(client, code) {
    const data = await codes.get(code);
    if (!data || data.clientId !== client.client_id) throw new InvalidGrantError();
    return data;
  }
  const provider = {
    clientsStore: {
      async getClient(id) {
        return clients.get(id);
      },
      async registerClient(client) {
        if (
          !client.redirect_uris.length ||
          !client.redirect_uris.every((url) => callback.test(url))
        )
          throw new InvalidClientMetadataError();
        await clients.set(client.client_id, client, 2592000);
        return client;
      },
    },
    async authorize(client, params, res) {
      validate(params.resource, params.scopes);
      if (!callback.test(params.redirectUri) || !client.redirect_uris.includes(params.redirectUri))
        throw new InvalidGrantError();
      const nonce = random();
      await requests.set(nonce, { ...params, clientId: client.client_id }, 600);
      if (hosted && !(await verifyPairing(undefined, res.req))) return login(res.req, res, nonce);
      consent(res, nonce);
    },
    async challengeForAuthorizationCode(client, code) {
      return (await grant(client, code)).codeChallenge;
    },
    async exchangeAuthorizationCode(client, code, verifier, redirect, target) {
      const data = await grant(client, code);
      validate(target);
      if (redirect !== data.redirectUri) throw new InvalidGrantError();
      if (!(await codes.take(code))) throw new InvalidGrantError();
      return issue(client.client_id, data.owner);
    },
    async exchangeRefreshToken(client, token, scopes, target) {
      validate(target, scopes);
      const data = await refresh.get(token);
      if (data?.clientId !== client.client_id) throw new InvalidGrantError();
      if (!(await refresh.take(token))) throw new InvalidGrantError();
      return issue(client.client_id, data.owner);
    },
    async verifyAccessToken(token) {
      const data = await access.get(token);
      if (!data) throw new InvalidTokenError();
      return { ...data, token, resource, scopes: [scope] };
    },
    async revokeToken(client, { token }) {
      if ((await refresh.get(token))?.clientId === client.client_id) await refresh.drop(token);
      if ((await access.get(token))?.clientId === client.client_id) await access.drop(token);
    },
  };
  function login(req, res, requestId) {
    req.session.mcpLogin = {
      requestId,
      state: 'bynder-mcp.' + random(),
      expires: Date.now() + 600000,
    };
    res.set('Cache-Control', 'no-store').redirect(303, '/api/v1/bynder/auth/mcp-google');
  }
  function consent(res, nonce) {
    res
      .set({
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
        'Cache-Control': 'no-store',
        // A no-referrer form POST can send Origin: null, breaking same-origin consent.
        'Referrer-Policy': 'strict-origin',
      })
      .send(
        `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect Bynder</title><main><h1>Connect Bynder to ChatGPT</h1><p>Allow ChatGPT to read projects, notes and plans, create and append notes, and create plans and tasks. Only continue if you started this connection in ChatGPT.</p>${hosted ? '<p>Use your signed-in Bynder account</p><form method="post" action="/api/v1/bynder/mcp/approve">' : `<p>Run <code>npm run mcp:connect</code> in microserver-api. Enter the one-time code here. Never paste it into chat.</p><form method="post" action="/api/v1/bynder/mcp/approve">`}<input type="hidden" name="requestId" value="${nonce}">${hosted ? '' : `<label>Pairing code <input required type="password" name="code" autocomplete="one-time-code"></label>`} <button>Allow access / אישור גישה</button></form><hr><section lang="he" dir="rtl"><h2>חיבור Bynder ל־ChatGPT</h2><p>האישור מאפשר לקרוא פרויקטים, פתקים ותוכניות, ליצור פתקים, תוכניות ומשימות ולהוסיף תוכן לפתקים. יש לאשר רק אם התחלת את החיבור בעצמך.</p></section></main></html>`,
      );
  }
  if (hosted)
    app.get('/api/v1/bynder/mcp/resume', async (req, res) => {
      const nonce = req.session.mcpConsent;
      delete req.session.mcpConsent;
      if (!nonce || !(await requests.get(nonce)) || !(await verifyPairing(undefined, req)))
        return res.status(403).send('Reconnect in ChatGPT / יש להתחבר מחדש ב־ChatGPT');
      consent(res, nonce);
    });
  app.post(
    '/api/v1/bynder/mcp/approve',
    rateLimit({ windowMs: 60000, limit: 10 }),
    async (req, res) => {
      const { requestId, code } = req.body || {};
      const request = typeof requestId === 'string' && (await requests.get(requestId));
      if (req.headers.origin !== origin)
        return res
          .status(403)
          .send(
            'Could not verify the approval page. Restart from ChatGPT / לא ניתן לאמת את הדף. יש להתחיל מחדש ב־ChatGPT',
          );
      if (!request || (!hosted && typeof code !== 'string'))
        return res
          .status(403)
          .send(
            'This request expired or was already used. Reconnect in ChatGPT / הבקשה פגה או כבר נוצלה. יש להתחבר מחדש ב־ChatGPT',
          );
      const owner = await verifyPairing(code, req);
      if (!owner && hosted) return login(req, res, requestId);
      if (!owner) return res.status(403).send('Invalid or expired pairing');
      if (!(await requests.take(requestId))) return res.sendStatus(403);
      request.owner = owner;
      const result = random();
      await codes.set(result, request, 90);
      const url = new URL(request.redirectUri);
      url.searchParams.set('code', result);
      if (request.state) url.searchParams.set('state', request.state);
      res.set('Cache-Control', 'no-store').redirect(303, url.href);
    },
  );
  const issuer = new URL(resource.href + '/oauth');
  const metadataPath = '/.well-known/oauth-protected-resource' + resource.pathname;
  app.use(
    metadataPath,
    metadataHandler({
      resource: resource.href,
      authorization_servers: [issuer.href],
      scopes_supported: [scope],
      resource_name: 'Bynder',
    }),
  );
  // The SDK resolves endpoint paths at the domain root. Advertise the actual service mount instead.
  app.use(
    '/.well-known/oauth-authorization-server' + issuer.pathname,
    metadataHandler({
      issuer: issuer.href,
      authorization_endpoint: issuer.href + '/authorize',
      token_endpoint: issuer.href + '/token',
      registration_endpoint: issuer.href + '/register',
      revocation_endpoint: issuer.href + '/revoke',
      response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      scopes_supported: [scope],
    }),
  );
  app.use(
    issuer.pathname,
    mcpAuthRouter({
      provider,
      issuerUrl: issuer,
      resourceServerUrl: resource,
      scopesSupported: [scope],
    }),
  );
  return requireBearerAuth({
    verifier: provider,
    requiredScopes: [scope],
    expectedResource: resource,
    resourceMetadataUrl: origin + metadataPath,
  });
}
