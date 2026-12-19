import { setTimeout, clearTimeout } from 'node:timers';
import { Buffer } from 'node:buffer';
import { console } from 'node:console';
import { URL } from 'node:url';
import { spawn } from 'node:child_process';
import { readFileSync, unlinkSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { application } from '../../src/services/bynder/mcp/server.js';
import { connect, repository } from '../../src/services/bynder/mcp/store.js';
import { digest } from '../../src/services/bynder/mcp/auth.js';

const port = Number(process.env.BYNDER_MCP_PORT || 43871);
const local = 'http://127.0.0.1:' + port;
let tunnel;
function share() {
  return new Promise((resolve, reject) => {
    tunnel = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', local], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    tunnel.once('error', reject);
    tunnel.once('exit', () => {
      console.error('Tunnel closed');
      process.exit(1);
    });
    const timer = setTimeout(() => reject(Error('Tunnel timeout')), 40000);
    tunnel.stderr.on('data', (data) => {
      const match = data.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    });
  });
}
function verify(code) {
  try {
    const path = 'data/bynder-mcp/pair';
    const { hash, expires } = JSON.parse(readFileSync(path, 'utf8'));
    if (expires <= Date.now() || !timingSafeEqual(digest(code), Buffer.from(hash, 'hex'))) return false;
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}
process.on('exit', () => tunnel?.kill());
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(0));
try {
  const store = repository(await connect());
  const origin = process.argv.includes('--share')
    ? await share()
    : process.env.BYNDER_MCP_ORIGIN || local;
  if (origin !== local && (!origin.startsWith('https://') || new URL(origin).origin !== origin))
    throw Error();
  const server = application(origin, store, verify).listen(port, '127.0.0.1', () =>
    console.log('Bynder MCP ' + origin + '/api/v1/bynder/mcp'),
  );
  server.on('error', () => {
    console.error('Could not bind local MCP port');
    process.exit(1);
  });
} catch (error) {
  console.error(
    'Bynder MCP startup failed. Check database, owner, origin and tunnel configuration.',
    error.name,
  );
  process.exit(1);
}
