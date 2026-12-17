import { randomUUID, createHash } from 'node:crypto';
import type { Db } from 'mongodb';
import type { Outcome } from './workspace-mail.js';
import { logger } from './logger.js';

type Job = {
  _id: string;
  event?: string;
  uid: string;
  addressHash: string;
  locale: 'en' | 'he';
  state: Outcome | 'queued' | 'preparing' | 'sending';
  created: Date;
  due: Date;
  expires: Date;
  attempts: number;
  lease?: string;
};
export const addressHash = (email: string) =>
  createHash('sha256').update(email.toLowerCase()).digest('hex');
type Channel = 'verificationMail' | 'orderMail';
const jobs = (db: Db, channel: Channel = 'verificationMail') => db.collection<Job>(channel);
const limits = (db: Db) =>
  db.collection<{ _id: string; count: number; expires: Date }>('mailLimits');
const indexes = {
  verificationMail: new WeakMap<Db, Promise<void>>(),
  orderMail: new WeakMap<Db, Promise<void>>(),
};
async function prepare(db: Db, channel: Channel = 'verificationMail') {
  const indexed = indexes[channel];
  let pending = indexed.get(db);
  if (!pending) {
    pending = Promise.all([
      jobs(db, channel).createIndex({ state: 1, due: 1 }),
      jobs(db, channel).createIndex({ created: -1 }),
      jobs(db, channel).createIndex({ expires: 1 }, { expireAfterSeconds: 0 }),
      limits(db).createIndex({ expires: 1 }, { expireAfterSeconds: 0 }),
    ])
      .then(() => undefined)
      .catch((e) => {
        indexed.delete(db);
        throw e;
      });
    indexed.set(db, pending);
  }
  await pending;
}
class Limited extends Error {
  constructor(readonly seconds: number) {
    super();
  }
}
export async function queueVerification(db: Db, uid: string, email: string, locale: Job['locale']) {
  await prepare(db);
  const now = Date.now(),
    address = addressHash(email);
  const keys: [string, number, number][] = [
    ['address:' + address, 60000, 1],
    ['account:' + uid, 3600000, 5],
    ['hourglass', 86400000, 500],
  ];
  try {
    await db.client.withSession((s) =>
      s.withTransaction(
        async () => {
          for (const [key, window, max] of keys) {
            const row = await limits(db).findOneAndUpdate(
              { _id: key },
              [
                {
                  $set: {
                    count: {
                      $cond: [{ $gt: ['$expires', new Date(now)] }, { $add: ['$count', 1] }, 1],
                    },
                    expires: {
                      $cond: [
                        { $gt: ['$expires', new Date(now)] },
                        '$expires',
                        new Date(now + window),
                      ],
                    },
                  },
                },
              ],
              { session: s, upsert: true, returnDocument: 'after' },
            );
            if (!row || row.count > max)
              throw new Limited(
                Math.max(1, Math.ceil(((row?.expires.getTime() ?? now + 60000) - now) / 1000)),
              );
          }
          await jobs(db).insertOne(
            {
              _id: randomUUID(),
              uid,
              addressHash: address,
              locale,
              state: 'queued',
              created: new Date(now),
              due: new Date(now),
              expires: new Date(now + 7 * 86400000),
              attempts: 0,
            },
            { session: s },
          );
        },
        { writeConcern: { w: 'majority' } },
      ),
    );
    return 0;
  } catch (e) {
    if (e instanceof Limited) return e.seconds;
    if (e instanceof Error && 'code' in e && e.code === 11000) return 60;
    throw e;
  }
}

type PrepareMessage = (job: Readonly<Job>) => Promise<null | (() => Promise<Outcome>)>;
export async function queueOrder(
  db: Db,
  uid: string,
  email: string,
  event: string,
  locale: Job['locale'],
) {
  await prepare(db, 'orderMail');
  const now = new Date();
  await jobs(db, 'orderMail').updateOne(
    { _id: addressHash(JSON.stringify([uid, event])) },
    {
      $setOnInsert: {
        uid,
        event,
        addressHash: addressHash(email),
        locale,
        state: 'queued',
        created: now,
        due: now,
        expires: new Date(now.getTime() + 30 * 86400000),
        attempts: 0,
      },
    },
    { upsert: true },
  );
}
export async function processMail(
  db: Db,
  build: PrepareMessage,
  channel: Channel = 'verificationMail',
) {
  await prepare(db, channel);
  const now = new Date(),
    lease = randomUUID();
  const queue = jobs(db, channel);
  // An interrupted send may already have reached Gmail. Never replay it blindly.
  await queue.updateMany(
    { state: 'sending', due: { $lte: now } },
    { $set: { state: 'uncertain' } },
  );
  const job = await queue.findOneAndUpdate(
    { state: { $in: ['queued', 'preparing'] }, due: { $lte: now } },
    {
      $set: { state: 'preparing', lease, due: new Date(Date.now() + 90000) },
      $inc: { attempts: 1 },
    },
    { sort: { due: 1 }, returnDocument: 'after' },
  );
  if (!job) return false;
  const owner = { _id: job._id, lease };
  let state: Outcome = 'failed';
  if (
    job.attempts <= 3 &&
    Date.now() - job.created.getTime() < (channel === 'orderMail' ? 86400000 : 600000)
  ) {
    let sending = false;
    try {
      const send = await build(job);
      if (!send) state = 'skipped';
      else {
        const claim = await queue.updateOne(
          { ...owner, state: 'preparing' },
          { $set: { state: 'sending', due: new Date(Date.now() + 90000) } },
        );
        if (!claim.modifiedCount) return true;
        sending = true;
        state = await send();
      }
    } catch {
      state = sending ? 'uncertain' : 'retry';
    }
  }
  if (state === 'retry' && job.attempts >= 3) state = 'failed';
  const next = state === 'retry' ? 'queued' : state;
  await queue.updateOne(owner, {
    $set: { state: next, due: new Date(Date.now() + 15000 * job.attempts) },
    $unset: { lease: '' },
  });
  if (next === 'failed' || next === 'uncertain')
    logger.warn('Outgoing mail needs attention', { id: job._id, state: next });
  return true;
}
export async function mailHistory(db: Db, channel: Channel = 'verificationMail') {
  return jobs(db, channel)
    .find({}, { projection: { _id: 0, state: 1, created: 1, attempts: 1 } })
    .sort({ created: -1 })
    .limit(50)
    .toArray();
}
