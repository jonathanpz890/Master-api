import { z } from 'zod';
import type { Db, Document } from 'mongodb';
import type { Request } from 'express';
import { rows, check, day, hash, key, atomic, users, type Player } from './model.js';
const event = z.strictObject({
  eventId: key,
  sessionId: key,
  name: z
    .string()
    .regex(
      /^(launch|return|session|auth|navigation|level|progression|boost|currency|shop|iap|ad|social|daily|mission|inbox|error|sync)(_[a-z0-9]+)*$/,
    )
    .max(64),
  platform: z.enum(['ios', 'android']),
  version: z.string().regex(/^[\w.-]{1,40}$/),
  campaign: key.optional(),
  os: z.string().max(32).optional(),
  timestamp: z.iso.datetime(),
  level: z.int().min(1).max(1000).optional(),
  palace: z.int().min(1).max(10).optional(),
  properties: z
    .strictObject({
      moves: z.int().min(0).max(10000),
      seconds: z.number().min(0).max(86400),
      stars: z.int().min(0).max(3),
      assist: z.boolean(),
      item: key,
      screen: key,
      code: key,
      provider: key,
      amount: z.int().min(-1000000).max(1000000),
    })
    .partial()
    .optional(),
});
export async function ingest(db: Db, req: Request, p?: Player) {
  const events = z
    .array(event)
    .min(1)
    .max(50)
    .parse(req.path.endsWith('/batch') ? req.body?.events : [req.body]);
  const uid = p?._id ?? 'guest:' + hash(z.uuid().parse(req.get('X-Guest-Id')));
  check(
    p ? p.settings.analytics : req.get('X-Analytics-Consent') === 'true',
    403,
    'CONSENT_REQUIRED',
  );
  return atomic(db, async (session) => {
    if (p)
      check(
        await users(db).findOne(
          { _id: uid, active: true, 'settings.analytics': true },
          { session },
        ),
        403,
        'CONSENT_REQUIRED',
      );
    let accepted = 0;
    for (const e of events) {
      const time = new Date(e.timestamp),
        d = Math.floor(+time / day);
      check(
        +time <= Date.now() + 60000 &&
          +time >= Date.now() - 30 * day &&
          (!e.level || !e.palace || Math.ceil(e.level / 100) === e.palace),
        422,
        'INVALID_EVENT',
      );
      const _id = hash(JSON.stringify([uid, e.eventId]));
      const inserted = await rows(db, 'analyticsEvents').updateOne(
        { _id },
        { $setOnInsert: { ...e, uid, time, guest: !p, expires: new Date(+time + 120 * day) } },
        { session, upsert: true },
      );
      if (!inserted.upsertedCount) continue;
      accepted++;
      await rows(db, 'analyticsDaily').updateOne(
        {
          _id: hash(
            JSON.stringify([uid, d, e.name, e.platform, e.version, e.os, e.campaign, e.level]),
          ),
        },
        {
          $inc: { count: 1 },
          $setOnInsert: {
            uid,
            d,
            time: new Date(d * day),
            name: e.name,
            platform: e.platform,
            version: e.version,
            os: e.os,
            campaign: e.campaign,
            level: e.level,
            expires: new Date((d + 365) * day),
          },
        },
        { session, upsert: true },
      );
    }
    return { accepted, duplicates: events.length - accepted };
  });
}
const ratio = (a: number, b: number) => (b ? a / b : 0);
const mean = (a: number[]) =>
  ratio(
    a.reduce((x, y) => x + y, 0),
    a.length,
  );
export function stats(events: Document[]) {
  const wins = events.filter((e) => e.name === 'level_win'),
    starts = events.filter((e) => e.name === 'level_start');
  const reach = new Set(starts.map((e) => e.uid)),
    won = new Map<string, number>(),
    tries = new Map<string, number>();
  for (const e of events) {
    if (e.name === 'level_start') tries.set(e.uid, (tries.get(e.uid) ?? 0) + 1);
    if (e.name === 'level_win' && !won.has(e.uid) && tries.has(e.uid))
      won.set(e.uid, tries.get(e.uid)!);
  }
  const times = wins
    .map((e) => e.properties?.seconds)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  return {
    uniqueReach: reach.size,
    attempts: starts.length,
    wins: wins.length,
    completionRate: ratio(won.size, reach.size),
    firstTryRate: ratio([...won.values()].filter((v) => v === 1).length, reach.size),
    attemptsToFirstWin: mean([...won.values()]),
    meanSeconds: mean(times),
    medianSeconds: times.length
      ? mean([times[Math.floor((times.length - 1) / 2)], times[Math.floor(times.length / 2)]])
      : 0,
    meanMoves: mean(wins.map((e) => e.properties?.moves).filter(Number.isFinite)),
    stars: [1, 2, 3].map((s) => wins.filter((e) => e.properties?.stars === s).length),
    assists: events.filter((e) => e.properties?.assist).length,
    abandons: events.filter((e) => e.name === 'level_abandon').length,
    dropOff: reach.size - won.size,
  };
}
export const reports =
  'overview users active-users retention sessions levels progression funnels economy shop purchases ads social authentication platforms errors events'.split(
    ' ',
  );
export async function report(db: Db, req: Request) {
  const q = z
    .strictObject({
      from: z.iso.date(),
      to: z.iso.date(),
      os: z.string().max(32),
      version: z.string().max(40),
      campaign: key,
      platform: z.enum(['ios', 'android']),
      group: z.enum(['day', 'week', 'month']),
    })
    .partial()
    .parse(req.query);
  const end = q.to ? Date.parse(q.to) + day : Date.now(),
    start = q.from ? Date.parse(q.from) : end - 30 * day;
  check(start < end && end - start <= 120 * day, 400, 'RANGE');
  const filter: Document = { time: { $gte: new Date(start - 30 * day), $lt: new Date(end) } };
  for (const k of ['os', 'version', 'campaign', 'platform'] as const) if (q[k]) filter[k] = q[k];
  if (req.params.levelId)
    filter.level = z.coerce.number().int().min(1).max(1000).parse(req.params.levelId);
  const all = await rows(db, 'analyticsEvents')
    .find(filter)
    .sort({ time: 1 })
    .limit(100001)
    .toArray();
  check(all.length <= 100000, 413, 'NARROW_RANGE');
  const events = all.filter((e) => +e.time >= start),
    unique = (a: Document[]) => new Set(a.map((e) => e.uid)).size;
  const active = (n: number) => unique(all.filter((e) => +e.time >= end - n * day));
  const groups = new Map<string, Document[]>(),
    levels = new Map<number, Document[]>(),
    days = new Map<string, Set<number>>();
  for (const e of all) {
    const d = Math.floor(+e.time / day);
    if (!days.has(e.uid)) days.set(e.uid, new Set());
    days.get(e.uid)!.add(d);
    if (+e.time < start) continue;
    const group =
      q.group === 'month'
        ? e.timestamp.slice(0, 7)
        : q.group === 'week'
          ? new Date((d - ((d + 3) % 7)) * day).toISOString().slice(0, 10)
          : e.timestamp.slice(0, 10);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(e);
    if (e.level) {
      if (!levels.has(e.level)) levels.set(e.level, []);
      levels.get(e.level)!.push(e);
    }
  }
  const firstSeen = await rows(db, 'analyticsDaily')
    .aggregate([
      { $match: { uid: { $in: [...days.keys()] } } },
      { $group: { _id: '$uid', first: { $min: '$d' } } },
    ])
    .toArray();
  const observed = new Set(events.map((e) => e.uid));
  const cohorts = firstSeen
    .filter((e) => observed.has(e._id) && e.first >= Math.floor(start / day))
    .map((e) => days.get(e._id)!);
  const retention = [1, 3, 7, 14, 30].map((n) => {
    const eligible = cohorts.filter((s) => Math.min(...s) + n < Math.floor(end / day));
    return {
      day: n,
      eligible: eligible.length,
      rate: ratio(eligible.filter((s) => s.has(Math.min(...s) + n)).length, eligible.length),
    };
  });
  const uids = [...new Set(events.filter((e) => !e.guest).map((e) => e.uid))];
  const match = { uid: { $in: uids }, time: { $gte: new Date(start), $lt: new Date(end) } };
  const sales = await rows(db, 'purchases')
    .aggregate([
      { $match: { ...match, refunded: false, mode: 'production' } },
      { $group: { _id: '$uid', cents: { $sum: '$usdCents' } } },
    ])
    .toArray();
  const revenue = sales.reduce((v, s) => v + s.cents, 0) / 100;
  const economy = await rows(db, 'transactions')
    .aggregate([
      { $match: match },
      {
        $group: {
          _id: { source: '$source', item: '$item' },
          amount: { $sum: '$amount' },
          count: { $sum: 1 },
        },
      },
    ])
    .toArray();
  const counts = (prop: string, list: Document[] = events) => {
    const values = new Map<string, number>();
    for (const e of list) {
      const name = String(e[prop] ?? 'unknown');
      values.set(name, (values.get(name) ?? 0) + 1);
    }
    return [...values].map(([name, count]) => ({ name, count }));
  };
  const section = req.path.split('/')[2]!;
  const prefix: Record<string, string> = {
    ads: 'ad',
    authentication: 'auth',
    social: 'social',
    errors: 'error',
    shop: 'shop',
    purchases: 'iap',
    progression: 'progression',
  };
  const subset = events.filter((e) => e.name.split('_')[0] === prefix[section]);
  const details = prefix[section]
    ? {
        breakdown: counts('name', subset),
        properties: counts(
          'label',
          subset.map((e) => ({
            label:
              e.properties?.code ??
              e.properties?.provider ??
              e.properties?.item ??
              e.properties?.screen ??
              e.name,
          })),
        ),
      }
    : {};

  return {
    ...details,
    dau: active(1),
    wau: active(7),
    mau: active(30),
    stickiness: ratio(active(1), active(30)),
    users: unique(events),
    newUsers: cohorts.length,
    returning: unique(events) - cohorts.length,
    sessions: new Set(events.map((e) => JSON.stringify([e.uid, e.sessionId]))).size,
    retention,
    groups: [...groups].map(([date, a]) => ({ date, users: unique(a), events: a.length })),
    events: counts('name'),
    platforms: counts('platform'),
    levels: [...levels].map(([level, a]) => ({ level, ...stats(a) })),
    economy,
    revenue,
    conversion: ratio(sales.length, uids.length),
    arpu: ratio(revenue, uids.length),
    arppu: ratio(revenue, sales.length),
    funnels: ['launch', 'level_start', 'level_win', 'shop_open', 'iap_success'].map((name) => ({
      name,
      users: unique(events.filter((e) => e.name === name)),
    })),
  };
}
