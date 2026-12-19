import { mcpOrigin } from '../config/bynder-mcp.js';
import type { Express, RequestHandler } from 'express';
import { createLazyRouter } from './lazy-router.js';

export function mountBynderMcp(app: Express): void {
  const origin = mcpOrigin();
  if (!origin) return;
  const dispatch = createLazyRouter('bynder-mcp', async () => {
    const path = '../services/bynder/mcp/hosted.js';
    const service = await import(path);
    return service.hosted(origin);
  });
  const paths = new Set([
    '/api/v1/bynder/mcp',
    '/api/v1/bynder/mcp/oauth/authorize',
    '/api/v1/bynder/mcp/oauth/register',
    '/api/v1/bynder/mcp/oauth/token',
    '/api/v1/bynder/mcp/oauth/revoke',
    '/api/v1/bynder/mcp/approve',
    '/api/v1/bynder/mcp/resume',
    '/.well-known/oauth-authorization-server/api/v1/bynder/mcp/oauth',
    '/.well-known/oauth-protected-resource/api/v1/bynder/mcp',
  ]);
  const route: RequestHandler = (req, res, next) => {
    if (!paths.has(req.path)) return next();
    return dispatch(req, res, next);
  };
  app.use(route);
}
