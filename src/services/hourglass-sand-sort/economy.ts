import { z } from 'zod';
import { verify } from 'node:crypto';
import { check, rows, ledger, key, today, type Context, type Player } from './model.js';
import { resetMissions } from './play.js';
const price = z.int().min(1).max(1000000);
export const configSchema = z.strictObject({
  minVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  maintenance: z.boolean(),
  flags: z.record(key, z.boolean()),
  prices: z.array(price).length(7),
  skins: z.array(price).length(4),
  gifts: z.array(price).length(7),
  missions: z
    .array(
      z.strictObject({
        id: z.enum(['complete_level', 'valid_pours', 'flip_hourglasses']),
        target: price,
        reward: price,
      }),
    )
    .length(3)
    .refine((a) => a.map((m) => m.id).join() === 'complete_level,valid_pours,flip_hourglasses'),
  adsPerDay: z.int().min(0).max(100),
  adReward: price,
  events: z.array(z.string().max(200)).max(30),
  leaderboard: z.boolean(),
  support: z
    .string()
    .max(200)
    .refine((v) => !v || /^https:\/\//.test(v)),
});
export type Config = z.infer<typeof configSchema>;
export const defaults: Config = {
  minVersion: '0.0.0',
  maintenance: false,
  flags: {},
  prices: [300, 450, 750, 1500, 2500, 3000, 5000],
  skins: [5000, 12500, 25000, 50000],
  gifts: [50, 75, 100, 125, 150, 200, 250],
  missions: [
    { id: 'complete_level', target: 1, reward: 100 },
    { id: 'valid_pours', target: 8, reward: 150 },
    { id: 'flip_hourglasses', target: 5, reward: 50 },
  ],
  adsPerDay: 0,
  adReward: 50,
  events: [],
  leaderboard: true,
  support: '',
};
export const inventory = (p: Player) => ({
  skins: p.skins,
  equipped: p.equipped,
  stock: p.stock,
  ranks: p.ranks,
});
export function daily(p: Player, c: Config) {
  return {
    streak: p.streak,
    claimed: p.lastClaim >= today(),
    reward: p.lastClaim >= today() ? 0 : c.gifts[p.streak % 7]!,
  };
}
export function missions(p: Player, c: Config) {
  resetMissions(p);
  return c.missions.map((m, i) => ({
    ...m,
    count: p.counts[i]!,
    claimed: p.claimed.includes(m.id),
  }));
}
export async function spend(
  ctx: Context,
  path: string,
  body: unknown,
  c: Config,
  op: string,
  id: string,
) {
  const { p, db, session } = ctx;
  let amount = 0,
    item = id;
  if (path === '/rewards/daily/claim') {
    amount = daily(p, c).reward;
    check(amount);
    p.lastClaim = today();
    p.streak++;
  } else if (path === '/rewards/advertisement/claim') {
    const { proof, signature } = z
      .object({ proof: z.string().max(2048), signature: z.string().max(512) })
      .parse(body);
    const pub = process.env.HOURGLASS_AD_PUBLIC_KEY;
    check(pub && c.adsPerDay, 503, 'ADS_UNAVAILABLE');
    check(
      verify(
        null,
        Buffer.from(proof),
        pub.replaceAll('\\n', '\n'),
        Buffer.from(signature, 'base64url'),
      ),
      403,
      'INVALID_AD',
    );
    const receipt = z
      .object({
        id: key,
        player: z.literal(p.publicId),
        day: z.literal(today()),
        app: z.literal('hourglass-sand-sort'),
      })
      .parse(JSON.parse(proof));
    const ads = rows(db, 'dailyRewards');
    check((await ads.countDocuments({ uid: p._id, day: today() }, { session })) < c.adsPerDay);
    await ads.insertOne(
      { _id: receipt.id, uid: p._id, day: today(), time: new Date() },
      { session },
    );
    amount = c.adReward;
  } else if (path === '/missions/:id/claim') {
    const m = missions(p, c).find((v) => v.id === id);
    check(m && !m.claimed && m.count >= m.target);
    p.claimed.push(id);
    amount = m.reward;
  } else if (path === '/inbox/:id/claim') {
    const m = await rows(db, 'inbox').findOneAndUpdate(
      {
        _id: id,
        uid: p._id,
        expires: { $gt: new Date() },
        claimed: { $ne: true },
        reward: { $gt: 0 },
      },
      { $set: { claimed: true, read: true } },
      { session },
    );
    check(m);
    amount = price.parse(m.reward);
  } else {
    const { type, index, count, expectedRank } = z
      .strictObject({
        operationId: key,
        type: z.enum(['skin', 'boost']),
        index: z.int().min(0).max(9),
        count: z.union([z.literal(1), z.literal(5)]).default(1),
        expectedRank: z.int().optional(),
      })
      .parse(body);
    item = type + '-' + index;
    if (type === 'skin') {
      if (path === '/inventory/equip') {
        check(p.skins.includes(index));
        p.equipped = index;
      } else {
        check(path === '/shop/purchase' && index >= 6 && !p.skins.includes(index) && count === 1);
        amount = -c.skins[index - 6]!;
        p.skins.push(index);
      }
    } else {
      check(index < 7);
      const rank = p.ranks[index]!,
        cost = c.prices[index]!;
      if (path === '/inventory/use') {
        check(p.stock[index]! > 0);
        p.stock[index] = p.stock[index]! - 1;
      } else if (path === '/inventory/upgrade') {
        check(rank === expectedRank && rank < 4);
        amount = -cost * [0, 3, 10, 30][rank]!;
        p.ranks[index] = rank + 1;
      } else {
        check(path === '/shop/purchase');
        amount = -cost * (count === 5 ? 4 : 1);
        p.stock[index] = p.stock[index]! + count * (index < 2 ? (rank === 4 ? 5 : rank) : 1);
      }
    }
  }
  await ledger(ctx, op, path, amount, item);
  return { coins: p.coins, amount, inventory: inventory(p) };
}
