import { setTimeout, clearTimeout } from 'node:timers';
import { OAuth2Client } from 'google-auth-library';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { writeFile, readFile, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { URL } from 'node:url';
import console from 'node:console';

async function authorize() {
  const { installed } = JSON.parse(await readFile(process.argv[2], 'utf8'));
  if (!installed?.client_id?.endsWith('.apps.googleusercontent.com') || !installed.client_secret)
    throw new Error();
  const state = randomBytes(32).toString('hex');
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const client = new OAuth2Client(installed.client_id, installed.client_secret, base + '/');
  const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();
  const scope = 'https://www.googleapis.com/auth/gmail.send';
  const url = client.generateAuthUrl({
    scope,
    access_type: 'offline',
    prompt: 'consent select_account',
    state,
    code_challenge_method: 'S256',
    code_challenge: codeChallenge,
  });
  const timeout = setTimeout(() => server.close(), 300000);
  try {
    const code = await new Promise((resolve, reject) => {
      server.once('close', () => reject(new Error()));
      server.on('request', (req, res) => {
        const callback = new URL(req.url, base);
        if (
          req.headers.host !== server.address()?.address + ':' + server.address()?.port ||
          callback.origin !== base ||
          callback.pathname !== '/' ||
          callback.searchParams.get('state') !== state
        ) {
          res.writeHead(400).end();
          return;
        }
        res
          .writeHead(200, {
            'Content-Type': 'text/plain',
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
          })
          .end('Return to the terminal for authorization status.');
        const value = callback.searchParams.get('code');
        if (value) resolve(value);
        else reject(new Error());
      });
      console.log(
        'Open this Google consent URL locally and choose the sending mailbox. It expires in five minutes.\n' +
          url,
      );
    });
    const { tokens } = await client.getToken({ code, codeVerifier });
    if (!tokens.refresh_token || tokens.scope !== scope) throw new Error();
    const dir = await mkdtemp(join(homedir(), '.atrium-mail-'));
    const file = join(dir, 'workspace.env');
    await writeFile(
      file,
      [
        'MAIL_GOOGLE_CLIENT_ID=' + installed.client_id,
        'MAIL_GOOGLE_CLIENT_SECRET=' + installed.client_secret,
        'MAIL_GOOGLE_REFRESH_TOKEN=' + tokens.refresh_token,
        '',
      ].join('\n'),
      { mode: 0o600, flag: 'wx' },
    );
    console.log(
      'Copy these three settings into encrypted server secrets, then remove the local file: ' +
        file,
    );
  } finally {
    clearTimeout(timeout);
    server.close();
  }
}
authorize().catch(() => {
  console.error(
    'Authorization failed. Check the Desktop OAuth JSON file, Google consent and send-only scope.',
  );
  process.exitCode = 1;
});
