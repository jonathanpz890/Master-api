import { z } from 'zod';
import { campaign } from './campaign.js';
import { check, rows, week, ledger, today, hash, type Context, type Player } from './model.js';
type Layer = { color: string; n: number };
const volume = (a: Layer[]) => a.reduce((s, l) => s + l.n, 0);
export const moves = z
  .array(z.tuple([z.int().min(0).max(12), z.int().min(-1).max(12)]))
  .min(1)
  .max(2000);
export function replay(id: number, actions: z.infer<typeof moves>, elapsed: number) {
  const [sections, target, board] = campaign[id - 1]!;
  const raw = board.split('/'),
    seconds = 180 + (raw.length / 2 - 5) * 45 + (sections - 4) * 15;
  check(elapsed >= actions.length * 0.1 && elapsed <= seconds, 422, 'INVALID_TIME');
  const volumes = [4.12, 4.32, 4.22, 4.48, 4.38, 4.18, 4.56, 4.28, 4.42].map(
    (v) => v * (id <= 100 ? sections / 4 : 1),
  );
  const stacks = raw.map((s) =>
    Array.from(s, (color) => ({ color, n: volumes[+color]! / (board.split(color).length - 1) })),
  );
  const scale =
    4 /
    Math.max(
      4,
      ...stacks.map(volume),
      ...volumes.map((v, i) => (board.includes(String(i)) ? v / 2 : 0)),
    );
  for (const l of stacks.flat()) l.n *= scale;
  let flips = 0;
  const sorted = () => {
    const seen = new Set<string>();
    for (let i = 0; i < stacks.length; i += 2) {
      const colors = new Set([...stacks[i]!, ...stacks[i + 1]!].map((l) => l.color));
      for (const c of colors) {
        if (colors.size > 1 || seen.has(c)) return false;
        seen.add(c);
      }
    }
    return true;
  };
  for (const [a, b] of actions) {
    const upper = stacks[2 * a],
      lower = stacks[2 * a + 1];
    check(upper && lower && a !== b && !sorted(), 422, 'INVALID_MOVE');
    if (b === -1) {
      stacks[2 * a] = lower.reverse();
      stacks[2 * a + 1] = upper.reverse();
      flips++;
      continue;
    }
    const dest = stacks[2 * b],
      bottom = stacks[2 * b + 1],
      color = (upper.at(-1) ?? lower.at(-1))?.color;
    check(
      dest && bottom && color && (!dest.length || dest.at(-1)?.color === color),
      422,
      'INVALID_POUR',
    );
    let n = 0;
    for (const stack of [upper, lower]) {
      while (stack.at(-1)?.color === color) n += stack.pop()!.n;
      if (stack.length) break;
    }
    check(volume(dest) + volume(bottom) + n <= 8.000001, 422, 'OVERFLOW');
    dest.push({ color, n });
    let extra = volume(dest) - 4;
    while (extra > 1e-6) {
      const first = dest[0]!,
        amount = Math.min(extra, first.n);
      bottom.push({ color: first.color, n: amount });
      extra -= amount;
      first.n -= amount;
      if (first.n < 1e-6) dest.shift();
    }
  }
  check(sorted(), 422, 'UNSOLVED');
  return {
    stars:
      elapsed <= 45 || actions.length <= target
        ? 3
        : elapsed <= 90 || actions.length <= target + 4
          ? 2
          : 1,
    flips,
  };
}
export function clearReward(id: number, stars: number, old: number) {
  const pays = [0, 50, 65, 100];
  return stars <= old
    ? 0
    : pays[stars]! - pays[old]! + (old ? 0 : id % 100 === 0 ? 2500 : id % 10 === 0 ? 500 : 0);
}
export function resetMissions(p: Player) {
  if (p.missionDay !== today()) {
    p.missionDay = today();
    p.counts = [0, 0, 0];
    p.claimed = [];
  }
}
export async function complete(ctx: Context, id: number, body: unknown, op: string) {
  const { p, db, session } = ctx,
    uid = p._id;
  const { attemptId, actions } = z
    .strictObject({ attemptId: z.uuid(), actions: moves, operationId: z.string() })
    .parse(body);
  const attempt = await rows(db, 'attempts').findOneAndDelete(
    { _id: attemptId, level: id, uid, expires: { $gt: new Date() } },
    { session },
  );
  check(attempt && (id === 1 || p.verified[id - 2]), 409, 'ATTEMPT_REQUIRED');
  const elapsed = (Date.now() - attempt.time.getTime()) / 1000;
  const { stars, flips } = replay(id, actions, elapsed);
  const old = p.verified[id - 1]!,
    delta = Math.max(0, stars - old),
    reward = clearReward(id, stars, old);
  p.best[id - 1] = Math.max(stars, p.best[id - 1]!);
  if (delta) {
    p.verified[id - 1] = stars;
    p.stars += delta;
    p.achieved = new Date();
    await ledger(ctx, op, 'level', reward, String(id));
  }
  const skin = new Map([
    [50, 3],
    [100, 2],
    [200, 4],
    [300, 1],
    [400, 5],
  ]).get(id);
  if (skin && !p.skins.includes(skin)) p.skins.push(skin);
  resetMissions(p);
  p.counts = p.counts.map((v, i) => v + [1, actions.length - flips, flips][i]!);
  await rows(db, 'levelResults').updateOne(
    { uid, level: id },
    {
      $setOnInsert: { _id: hash(uid + ':' + id) },
      $min: { moves: actions.length, seconds: elapsed },
      $max: { stars },
      $inc: { wins: 1 },
      $set: { time: new Date() },
    },
    { session, upsert: true },
  );
  const snap = rows(db, 'leaderboardSnapshots'),
    w = week(),
    _id = hash(uid + ':' + w),
    record = await snap.findOne({ _id }, { session });
  const prior = record?.best?.[id] ?? 0;
  if (prior < stars)
    await snap.updateOne(
      { _id },
      {
        $set: { uid, week: w, publicId: p.publicId, achieved: new Date(), ['best.' + id]: stars },
        $inc: { stars: stars - prior },
      },
      { session, upsert: true },
    );
  if (!old && ([3, 5, 8, 12, 20, 50].includes(id) || id % 100 === 0))
    await rows(db, 'inbox').insertOne(
      {
        _id: hash(uid + ':milestone:' + id),
        uid,
        type: 'milestone',
        level: id,
        time: new Date(),
        read: false,
        expires: new Date(Date.now() + 31536000000),
      },
      { session },
    );
  return { stars, reward, totalStars: p.stars };
}
const stars = z.int().min(0).max(3);
const save = z.strictObject({
  level: z.int().min(0).max(999),
  moves: z.int().nonnegative(),
  chambers: z
    .string()
    .min(1)
    .max(16000)
    .regex(/^[0-9.,:/eE+-]+$/),
  schemaVersion: z.int(),
  introBoardRevision: z.literal(9),
  orientations: z.int(),
  broken: z.int(),
  storage: z.int().min(0).max(5),
  freeze: z.number(),
  bonus: z.number(),
  secondsRemaining: z.number(),
  completedLevelMask: z.int(),
});
export const syncSchema = z.strictObject({
  operationId: z.string(),
  version: z.int().nonnegative(),
  tutorialActions: stars.optional(),
  campaign: save.optional(),
});
export const migration = syncSchema.extend({
  levelBestStars: z.array(stars).max(1000),
  levelStars: z.record(z.string().regex(/^Hourglass\.LevelStars\.(0|[1-9]\d{0,2})$/), stars),
  profileJson: z.string().max(128000).optional(),
  weeklyJson: z.string().max(128000).optional(),
});
export function sync(p: Player, input: unknown, importing: boolean) {
  const data = importing ? migration.parse(input) : syncSchema.parse(input);
  check(data.version === p.version, 409, 'VERSION_CONFLICT');
  if (importing) {
    const data = migration.parse(input);
    check(!p.legacy, 409, 'ALREADY_IMPORTED');
    const best = p.best.map((v, i) =>
      Math.max(v, data.levelBestStars[i] ?? 0, data.levelStars['Hourglass.LevelStars.' + i] ?? 0),
    );
    check(
      best.some(Boolean) || data.campaign || data.tutorialActions || data.profileJson,
      422,
      'EMPTY_SAVE',
    );
    if (data.profileJson) {
      const legacy = z
        .object({
          schemaVersion: z.int().min(1).max(4),
          levelBestStars: z.array(stars).max(1000).optional(),
          tutorialActions: stars.optional(),
          soundEnabled: z.boolean().optional(),
          hapticsEnabled: z.boolean().optional(),
          reducedMotion: z.boolean().optional(),
          effectsVolume: z.number().min(0).max(1).optional(),
          sandPalette: z.int().min(0).max(9).optional(),
        })
        .parse(JSON.parse(data.profileJson));
      for (const [i, v] of (legacy.levelBestStars ?? []).entries()) best[i] = Math.max(best[i]!, v);
      p.tutorialActions |= legacy.tutorialActions ?? 0;
      if (!p.version)
        for (const k of [
          'soundEnabled',
          'hapticsEnabled',
          'reducedMotion',
          'effectsVolume',
          'sandPalette',
        ] as const)
          if (legacy[k] !== undefined) Object.assign(p.settings, { [k]: legacy[k] });
    }
    if (data.weeklyJson)
      z.record(z.string().regex(/^Hourglass\.WeeklyStars\.\d{8}\.(0|[1-9]\d{0,2})$/), stars).parse(
        JSON.parse(data.weeklyJson),
      );
    p.best = best;
    p.legacy = data;
  } else check(data.campaign || data.tutorialActions !== undefined, 422, 'EMPTY_SAVE');
  if (data.campaign) {
    check(data.campaign.level === 0 || p.best[data.campaign.level - 1], 422, 'LOCKED');
    if (!importing || !p.save) p.save = data.campaign;
  }
  p.tutorialActions |= data.tutorialActions ?? 0;
  return { best: p.best, stars: p.stars };
}
