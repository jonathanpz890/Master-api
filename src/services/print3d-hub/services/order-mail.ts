import mongoose from 'mongoose-print3d';
import { z } from 'zod';
import { workspace, sendMail } from '../../../lib/workspace-mail.js';
import { queueOrder, processMail, addressHash } from '../../../lib/mail-queue.js';
import { logger } from '../../../lib/logger.js';
import Order from '../models/Order';
import type { ICustomer } from '../models/Customer';

export function orderMailEnabled() {
  return (
    process.env.BLUEPRINT_ORDER_MAIL === 'true' &&
    Boolean(workspace()) &&
    z.email().safeParse(process.env.BLUEPRINT_MAIL_FROM).success
  );
}
const templates = {
  pending: ['Order received', 'ההזמנה התקבלה'],
  slicing: ['Preparing your model', 'המודל בהכנה'],
  printing: ['Printing started', 'ההדפסה החלה'],
  completed: ['Order completed', 'ההזמנה הושלמה'],
  shipped: ['Order shipped', 'ההזמנה נשלחה'],
} as const;
export function orderMessage(
  id: string,
  event: string,
  locale: 'he' | 'en',
  amount: number,
  currency?: string,
) {
  if (!Object.hasOwn(templates, event) || !/^P3D-[A-Za-z0-9-]{1,64}$/.test(id))
    throw new Error('Unsupported order event');
  const he = locale === 'he';
  const heading = templates[event as keyof typeof templates][he ? 1 : 0];
  const subject = heading + ' · ' + id;
  const price =
    currency === 'ILS' && event === 'pending'
      ? new Intl.NumberFormat(he ? 'he-IL' : 'en-IL', { style: 'currency', currency }).format(
          amount,
        )
      : '';
  const total = price ? (he ? 'סה״כ כולל מע״מ' : 'Total including VAT') + ' ' + price : '';
  const contact = he
    ? 'לשאלות על ההזמנה ניתן להשיב להודעה זו.'
    : 'Reply to this email with any questions about your order.';
  const text = ['Blueprint 3D Studios', subject, total, contact].filter(Boolean).join('\n\n');
  const html = `<!doctype html><html lang="${locale}" dir="${he ? 'rtl' : 'ltr'}"><body style="font:16px/1.6 Arial,sans-serif;color:#142d46"><main style="max-width:540px;margin:auto;padding:24px"><strong>Blueprint 3D Studios</strong><h1>${heading}</h1><p dir="ltr">${id}</p><p>${total}</p><p>${contact}</p></main></body></html>`;
  return { subject, text, html };
}

export async function deliverOrder() {
  const db = mongoose.connection.db as unknown as import('mongodb').Db | undefined;
  if (!orderMailEnabled() || !db || mongoose.connection.readyState !== 1) return false;
  // The order write stores its pending events atomically. A crash between upsert
  // and removal replays the same deterministic job, never a new message.
  const order = await Order.findOne({ 'mailEvents.0': { $exists: true } }).populate<{
    customer: ICustomer;
  }>('customer');
  const event = order?.mailEvents?.[0];
  if (order && event) {
    if (order.customer?.email)
      await queueOrder(db, order.id, order.customer.email, event, order.mailLocale ?? 'en');
    await Order.updateOne({ _id: order._id }, { $pull: { mailEvents: event } });
  }
  const sent = await processMail(
    db,
    async (job) => {
      const current = await Order.findOne({ id: job.uid }).populate<{ customer: ICustomer }>(
        'customer',
      );
      if (
        !current?.customer?.email ||
        !job.event ||
        addressHash(current.customer.email) !== job.addressHash
      )
        return null;
      if (job.event !== 'pending' && job.event !== current.status) return null;
      const message = orderMessage(
        current.id,
        job.event,
        job.locale,
        current.totalWithVat,
        current.currency,
      );
      return () =>
        sendMail({
          ...message,
          from: process.env.BLUEPRINT_MAIL_FROM!,
          name: 'Blueprint 3D Studios',
          to: current.customer.email,
        });
    },
    'orderMail',
  );
  return sent || Boolean(order);
}
let running = false;
export function startOrderMail() {
  if (running || !orderMailEnabled()) return;
  running = true;
  async function poll() {
    let busy = false;
    try {
      busy = await deliverOrder();
    } catch {
      logger.warn('Blueprint order mail queue unavailable');
    }
    setTimeout(poll, busy ? 1200 : 10000).unref();
  }
  void poll();
}
