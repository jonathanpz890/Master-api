import { randomUUID } from 'node:crypto';
import { z } from 'zod';

const credentials = z.object({
  clientId: z.string().endsWith('.apps.googleusercontent.com'),
  clientSecret: z.string().trim().min(1),
  refreshToken: z.string().trim().min(1),
});
export function workspace() {
  const result = credentials.safeParse({
    clientId: process.env.MAIL_GOOGLE_CLIENT_ID,
    clientSecret: process.env.MAIL_GOOGLE_CLIENT_SECRET,
    refreshToken: process.env.MAIL_GOOGLE_REFRESH_TOKEN,
  });
  return result.success ? result.data : null;
}
type Message = {
  from: string;
  name: string;
  to: string;
  subject: string;
  text: string;
  html: string;
};
const encode = (s: string) => Buffer.from(s).toString('base64');
function mime(message: Message) {
  const { from, name, to, subject, text, html } = message;
  if (
    !z.email().safeParse(from).success ||
    !z.email().safeParse(to).success ||
    /[\r\n]/.test(from + name + to + subject)
  )
    throw new Error('Invalid mail headers');
  const boundary = randomUUID();
  const part = (type: string, body: string) => [
    '--' + boundary,
    'Content-Type: text/' + type + '; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    ...(encode(body).match(/.{1,76}/g) ?? []),
  ];
  const lines = [
    'From: =?UTF-8?B?' + encode(name) + '?= <' + from + '>',
    'To: ' + to,
    'Subject: =?UTF-8?B?' + encode(subject) + '?=',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="' + boundary + '"',
    '',
    ...part('plain', text),
    ...part('html', html),
    '--' + boundary + '--',
    '',
  ];
  return Buffer.from(lines.join('\r\n')).toString('base64url');
}

export type Outcome = 'accepted' | 'retry' | 'failed' | 'uncertain' | 'skipped';
let cached: { client: ReturnType<typeof workspace>; token: string; until: number } | undefined;
async function accessToken(client: NonNullable<ReturnType<typeof workspace>>) {
  if (
    cached &&
    cached.until > Date.now() &&
    cached.client?.clientId === client.clientId &&
    cached.client.refreshToken === client.refreshToken
  )
    return cached.token;
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
    body: new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      refresh_token: client.refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const { access_token, expires_in } = z
    .object({ access_token: z.string().min(1), expires_in: z.number() })
    .parse(await response.json());
  cached = { client, token: access_token, until: Date.now() + 1000 * (expires_in - 60) };
  return access_token;
}

export async function sendMail(message: Message): Promise<Outcome> {
  const client = workspace();
  if (!client) return 'failed';
  const raw = mime(message);
  const token = await accessToken(client).catch(() => null);
  if (!token) return 'retry';
  try {
    const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw }),
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return 'accepted';
    if (response.status === 401) cached = undefined;
    if ([401, 429].includes(response.status)) return 'retry';
    return response.status >= 500 ? 'uncertain' : 'failed';
  } catch {
    return 'uncertain';
  }
}
