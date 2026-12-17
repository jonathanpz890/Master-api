import console from 'node:console';
import { writeFileSync } from 'node:fs';
import { createHourglassRouter } from './dist/services/hourglass-sand-sort/router.js';
import { defaults } from './dist/services/hourglass-sand-sort/economy.js';
const base = '/api/v1/hourglass-sand-sort';
const event = {
  eventId: 'event_1',
  name: 'level_start',
  sessionId: 'session_1',
  timestamp: new Date().toISOString(),
  platform: 'ios',
  version: '1.0.0',
  level: 1,
  palace: 1,
  properties: { assist: false },
};
const op = { operationId: '{{operationId}}' };
const values = {
  '/profile': { displayName: 'Sand Player' },
  '/profile/avatar': { avatarId: 1 },
  '/profile/settings': { analytics: true },
  '/progress/sync': { ...op, version: 0, tutorialActions: 1 },
  '/progress/migrate': {
    ...op,
    version: 0,
    levelBestStars: [1],
    levelStars: { 'Hourglass.LevelStars.0': 2 },
  },
  '/levels/:levelId/complete': {
    ...op,
    attemptId: '{{attemptId}}',
    actions: [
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
    ],
  },
  '/friends/requests': { friendCode: '{{friendCode}}' },
  '/friends/facebook/sync': { accessToken: '{{metaToken}}' },
  '/analytics/events': event,
  '/analytics/events/batch': { events: [event] },
  '/shop/purchase': { ...op, type: 'boost', index: 0, count: 1 },
  '/inventory/equip': { ...op, type: 'skin', index: 0 },
  '/inventory/use': { ...op, type: 'boost', index: 0 },
  '/inventory/upgrade': { ...op, type: 'boost', index: 0, expectedRank: 1 },
  '/rewards/advertisement/claim': { proof: '{{proof}}', signature: '{{signature}}' },
  '/notifications/preferences': { social: true },
  '/devices/register': { deviceId: '{{deviceId}}', platform: 'ios', token: '{{pushToken}}' },
  '/webhooks/apple': { signedPayload: '{{signedPayload}}' },
  '/webhooks/google': { message: { data: '{{data}}' } },
  '/purchases/restore': { receipts: [{ store: 'apple', sku: '{{sku}}', token: '{{receipt}}' }] },
};
const adminValues = {
  balance: 100,
  grant: { type: 'boost', index: 0 },
  suspend: true,
  exclude: true,
  config: { maintenance: false },
  shop: { prices: defaults.prices, skins: defaults.skins },
  missions: defaults.missions,
  rewards: defaults.gifts,
  inbox: { type: 'gift', text: 'Welcome', reward: 50, days: 7 },
};
const paths = {},
  items = [];
function schema(v) {
  if (Array.isArray(v)) return { type: 'array', items: schema(v[0]) };
  if (typeof v === 'object')
    return {
      type: 'object',
      properties: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, schema(x)])),
    };
  return { type: typeof v };
}
for (const { route } of createHourglassRouter().stack) {
  if (!route) continue;
  for (const path of [route.path].flat()) {
    const method = route.methods._all
      ? path.endsWith('providers') && path.includes('sync')
        ? 'post'
        : 'get'
      : Object.keys(route.methods)[0];
    const url = path.replace(/:(\w+)/g, '{$1}');
    paths[url] ??= {};
    if (paths[url][method]) continue;
    const admin =
      path.startsWith('/admin/') || (method === 'get' && path.startsWith('/analytics/'));
    const open = path.startsWith('/config') || path === '/webhooks/apple';
    const headers = { 'X-Game-Version': '1.0.0' };
    if (!open)
      headers.Authorization =
        'Bearer {{' +
        (admin ? 'dashboardKey' : path === '/webhooks/google' ? 'pubsubToken' : 'firebaseToken') +
        '}}';
    if (admin)
      Object.assign(headers, { 'X-Admin-Actor': '{{actor}}', 'X-Admin-Key': '{{adminKey}}' });
    const parameters = [...path.matchAll(/:(\w+)/g)].map((m) => ({
      in: 'path',
      name: m[1],
      required: true,
      schema: { type: 'string' },
    }));
    const query =
      path === '/friends/search' || path === '/admin/players'
        ? ['q']
        : path.startsWith('/leaderboard')
          ? ['limit', 'cursor', ...(path.endsWith('history') ? ['week'] : [])]
          : admin && path.startsWith('/analytics')
            ? ['from', 'to', 'os', 'version', 'platform', 'campaign', 'group']
            : [];
    for (const name of query)
      parameters.push({ name, in: 'query', required: name === 'q', schema: { type: 'string' } });
    const title = method.toUpperCase() + ' ' + path;
    if (
      method !== 'get' &&
      !path.startsWith('/auth/') &&
      !path.startsWith('/purchases/') &&
      !path.startsWith('/webhooks/') &&
      !path.startsWith('/analytics/') &&
      !admin
    )
      parameters.push({ in: 'header', name: 'Idempotency-Key', schema: { type: 'string' } });
    const endpoint = {
      summary: path==='/auth/verification'?'Queue verification for the unverified Firebase password account':title,
      parameters,
      security: open ? [] : admin ? [{ bearer: [], actor: [], adminKey: [] }] : [{ bearer: [] }],
      responses: {
        [path.startsWith('/auth/logout') || path === '/auth/account' ? '204' : path==='/auth/verification'?'202':'200']: {
          description: 'Success',
        },
        default: { description: 'Error with code and requestId' },
      },
    };
    const req = {
      method: method.toUpperCase(),
      url:
        '{{baseUrl}}' + path.replace(/:(\w+)/g, '{{$1}}') + (query.includes('q') ? '?q={{q}}' : ''),
    };
    if (!['get'].includes(method) && !path.startsWith('/auth/')) {
      headers['Idempotency-Key'] = '{{operationId}}';
      if (method !== 'delete') {
        const body = admin
          ? {
              ...op,
              reason: 'QA fixture',
              publicId: '{{publicId}}',
              value: adminValues[path.split('/').at(-1)],
            }
          : (values[path] ??
            (path.includes('/verify') ? { token: '{{receipt}}', sku: '{{sku}}' } : op));
        headers['Content-Type'] = 'application/json';
        req.body = { mode: 'raw', raw: JSON.stringify(body, null, 2) };
        endpoint.requestBody = {
          content: { 'application/json': { schema: schema(body), example: body } },
        };
      }
    }
    req.header = Object.entries(headers).map(([key, value]) => ({ key, value }));
    if (method === 'get' && path === '/profile')
      endpoint.responses['200'].content = {
        'application/json': { schema: schema({ id: 'uid', displayName: 'name' }) },
      };
    if (path.startsWith('/leaderboard')) {
      const row = {
        rank: 1,
        publicId: 'id',
        displayName: 'name',
        avatarId: 0,
        stars: 3,
        isCurrentPlayer: true,
      };
      const data = schema({
        players: [row],
        currentPlayer: row,
        totalPlayers: 1,
        hasMore: false,
        nextCursor: 'cursor',
      });
      data.properties.currentPlayer.nullable = true;
      data.properties.nextCursor.nullable = true;
      endpoint.responses['200'].content = { 'application/json': { schema: data } };
    }
    paths[url][method] = endpoint;
    items.push({ name: title, request: req });
  }
}
const save = (file, v) => writeFileSync(file, JSON.stringify(v, null, 2) + '\n');
save('hourglass.openapi.json', {
  openapi: '3.0.3',
  info: { title: 'Hourglass Sand Sort', version: '1.0.0' },
  servers: [{ url: base }],
  components: {
    securitySchemes: {
      bearer: { type: 'http', scheme: 'bearer' },
      actor: { type: 'apiKey', in: 'header', name: 'X-Admin-Actor' },
      adminKey: { type: 'apiKey', in: 'header', name: 'X-Admin-Key' },
    },
  },
  paths,
});
save('hourglass.postman_collection.json', {
  info: {
    name: 'Hourglass isolated QA',
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  variable: [
    { key: 'baseUrl', value: 'http://localhost:3000' + base },
    { key: 'levelId', value: '1' },
  ],
  event: [
    {
      listen: 'prerequest',
      script: {
        type: 'text/javascript',
        exec: [
          "pm.variables.set('operationId', pm.variables.replaceIn('{{$guid}}'));",
          "if (pm.request.method === 'DELETE' && !pm.environment.get('allowDeletion')) pm.execution.skipRequest();",
        ],
      },
    },
  ],
  item: items,
});
console.log(items.length, 'operations');
