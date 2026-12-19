export function mcpOrigin(): string | null {
  const address = process.env.BYNDER_MCP_ORIGIN || process.env.BYNDER_SERVER_URL;
  if (!address || process.env.BYNDER_MCP_ENABLED === 'false' || !URL.canParse(address)) return null;
  const url = new URL(address);
  if (url.username || url.password) return null;
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (local && !['development', 'test'].includes(process.env.NODE_ENV ?? '')) return null;
  return url.protocol === 'https:' || (local && url.protocol === 'http:') ? url.origin : null;
}
