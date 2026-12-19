import { console } from 'node:console';
import { mkdirSync, writeFileSync } from 'node:fs';
import { random, digest } from '../../src/services/bynder/mcp/auth.js';
mkdirSync('data/bynder-mcp', { recursive: true, mode: 0o700 });
const code = random();
writeFileSync(
  'data/bynder-mcp/pair',
  JSON.stringify({ hash: digest(code).toString('hex'), expires: Date.now() + 600000 }),
  { mode: 0o600 },
);
console.log(
  'Bynder one-time approval code (10 minutes). Only enter this on your own Bynder authorization page.\n' +
    code,
);
