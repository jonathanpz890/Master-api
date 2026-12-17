import { getAuth } from 'firebase-admin/auth';
import type { RequestHandler } from 'express';
import { z } from 'zod';
import { addressHash, processMail, queueVerification } from '../../lib/mail-queue.js';
import { sendMail, workspace } from '../../lib/workspace-mail.js';
import { logger } from '../../lib/logger.js';
import { database, check } from './model.js';
import { firebase, verificationIdentity } from './auth.js';

function sender() {
  const from = process.env.HOURGLASS_MAIL_FROM;
  return process.env.HOURGLASS_BRANDED_VERIFICATION === 'true' &&
    workspace() &&
    from &&
    z.email().safeParse(from).success
    ? from
    : null;
}
export const brandedVerification = () => Boolean(sender());
export const requestVerification: RequestHandler = async (req, res) => {
  check(sender(), 503, 'BRANDED_MAIL_DISABLED');
  const { uid, email } = await verificationIdentity(req);
  check(z.email().safeParse(email).success, 400, 'INVALID_EMAIL');
  const retryAfter = await queueVerification(
    await database(),
    uid,
    email,
    req.acceptsLanguages('en', 'he') === 'he' ? 'he' : 'en',
  );
  if (retryAfter) res.set('Retry-After', String(retryAfter));
  check(!retryAfter, 429, 'VERIFICATION_LIMIT');
  res.sendStatus(202);
};

export async function deliverVerification() {
  const from = sender();
  if (!from) return false;
  return processMail(await database(), async (job) => {
    const auth = getAuth(firebase());
    const user = await auth.getUser(job.uid);
    if (
      user.disabled ||
      user.emailVerified ||
      !user.email ||
      addressHash(user.email) !== job.addressHash
    )
      return null;
    const to = user.email;
    const link = await auth.generateEmailVerificationLink(to);
    if (new URL(link).protocol !== 'https:') throw new Error('Invalid verification link');
    const he = job.locale === 'he';
    const subject = he ? 'אימות כתובת האימייל' : 'Verify your Hourglass email';
    const intro = he
      ? 'כדי להמשיך לשחק ב־Hourglass Sand Sort, יש לאמת את כתובת האימייל.'
      : 'Verify your email address to continue playing Hourglass Sand Sort.';
    const label = he ? 'אימות כתובת האימייל' : 'Verify email address';
    const note = he
      ? 'אם לא ביקשת את ההודעה הזו, אפשר להתעלם ממנה.'
      : 'If you didn’t request this email, you can ignore it.';
    const href = link.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
    const html = `<!doctype html><html lang="${job.locale}" dir="${he ? 'rtl' : 'ltr'}"><body style="font:16px/1.6 Arial,sans-serif;color:#18283a"><main style="max-width:520px;margin:auto;padding:24px"><strong>Hourglass Sand Sort</strong><h1>${subject}</h1><p>${intro}</p><p><a style="display:inline-block;padding:12px 20px;background:#184c50;color:white;border-radius:8px" href="${href}">${label}</a></p><p>${note}</p></main></body></html>`;
    return () =>
      sendMail({
        name: 'Hourglass Sand Sort',
        from,
        to,
        subject,
        html,
        text: [intro, link, note].join('\n\n'),
      });
  });
}

export function startMailWorker() {
  if (!sender()) {
    if (process.env.HOURGLASS_BRANDED_VERIFICATION === 'true')
      logger.warn('Incomplete Workspace mail settings. Using Firebase verification.');
    return () => {};
  }
  let stopped = false;
  let timer: NodeJS.Timeout;
  async function poll() {
    let busy = false;
    try {
      busy = await deliverVerification();
    } catch {
      logger.warn('Verification queue unavailable');
    }
    if (!stopped) timer = setTimeout(poll, busy ? 1000 : 5000).unref();
  }
  void poll();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
