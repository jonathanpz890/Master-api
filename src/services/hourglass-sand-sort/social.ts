import { z } from 'zod';
import type { Db, Filter } from 'mongodb';
import {
  users,
  rows,
  ranking,
  visible,
  check,
  key,
  hash,
  week,
  day,
  type Player,
  type Context,
} from './model.js';
import { firebase } from './auth.js';
import { getAuth } from 'firebase-admin/auth';
export const pair = (a: string, b: string) => hash(JSON.stringify([a, b].sort()));
export async function friends(db: Db, p: Player, state: string) {
  const links = await rows(db, 'friendships').find({ members: p._id, state }).toArray();
  return links
    .filter((l) => state !== 'blocked' || l.blocks.includes(p._id))
    .map((l) => l.members.find((u: string) => u !== p._id) as string);
}
export async function change(ctx: Context, action: string, id: string) {
  const { db, p, session } = ctx,
    uid = p._id,
    c = rows(db, 'friendships');
  const request = ['accept', 'decline', 'cancel'].includes(action);
  const previous = request
    ? await c.findOne({ _id: id, members: uid, state: 'pending' }, { session })
    : null;
  const other = await users(db).findOne(
    request
      ? { _id: previous?.members.find((u: string) => u !== uid) ?? '', active: true }
      : { active: true, $or: [{ publicId: id }, { friendCode: id }] },
    { session },
  );
  check(other && other._id !== uid, 404, 'PLAYER_NOT_FOUND');
  const target = other._id,
    _id = pair(uid, target),
    old = await c.findOne({ _id }, { session });
  const blocks = new Set<string>(old?.blocks ?? []);
  let state = '';
  if (action === 'block') {
    blocks.add(uid);
    state = 'blocked';
  } else if (action === 'unblock') {
    check(blocks.delete(uid));
    if (blocks.size) state = 'blocked';
  } else if (action === 'request') {
    check(!old);
    state = 'pending';
  } else if (action === 'remove') check(old?.state === 'accepted');
  else {
    check(
      previous && previous._id === _id && (previous.sender === uid) === (action === 'cancel'),
      403,
      'REQUEST_FORBIDDEN',
    );
    if (action === 'accept') state = 'accepted';
  }
  if (state)
    await c.replaceOne(
      { _id },
      {
        _id,
        members: [uid, target].sort(),
        sender: old?.sender ?? uid,
        state,
        blocks: [...blocks],
        time: new Date(),
      },
      { session, upsert: true },
    );
  else await c.deleteOne({ _id }, { session });
  if (action === 'request' || action === 'accept')
    await rows(db, 'inbox').insertOne(
      {
        _id: hash(_id + action + p.version),
        uid: target,
        sender: uid,
        type: action,
        publicId: p.publicId,
        time: new Date(),
        read: false,
        expires: new Date(Date.now() + 30 * day),
      },
      { session },
    );
  return { id: _id, state: state || 'removed' };
}
export async function board(db: Db, p: Player, kind: string, input: unknown) {
  const {
    limit,
    cursor,
    week: start,
  } = z
    .strictObject({
      limit: z.coerce.number().int().min(1).max(100).default(50),
      cursor: z.string().max(512).optional(),
      week: z.coerce.number().int().optional(),
    })
    .parse(input);
  const filter: Filter<Player> = { active: true, eligible: true, 'best.11': { $gt: 0 } };
  if (kind === 'friends') filter._id = { $in: [p._id, ...(await friends(db, p, 'accepted'))] };
  const weekly = ['weekly', 'history'].includes(kind),
    w = kind === 'history' ? (start ?? week() - 7) : week();
  check(!weekly || (w <= week() && (w + 3) % 7 === 0), 400, 'INVALID_WEEK');
  const scope = hash(JSON.stringify([kind, p.publicId, weekly ? w : 'campaign-v2']));
  const pipeline = weekly
    ? [
        { $match: { week: w } },
        { $lookup: { from: 'users', localField: 'uid', foreignField: '_id', as: 'person' } },
        { $unwind: '$person' },
        { $match: { 'person.active': true, 'person.eligible': true } },
        { $set: { displayName: '$person.displayName', avatarId: '$person.avatarId' } },
      ]
    : [
        { $match: filter },
        // Use the same saved campaign as the game, including migrated progress.
        // A cleared level unlocks the following one, capped at level 1000.
        {
          $project: {
            publicId: 1,
            displayName: 1,
            avatarId: 1,
            achieved: 1,
            stars: { $sum: '$best' },
            level: {
              $min: [
                1000,
                {
                  $add: [
                    2,
                    {
                      $max: {
                        $filter: {
                          input: { $range: [0, { $size: '$best' }] },
                          as: 'i',
                          cond: { $gt: [{ $arrayElemAt: ['$best', '$$i'] }, 0] },
                        },
                      },
                    },
                  ],
                },
              ],
            },
          },
        },
        { $match: { level: { $gt: 12 } } },
      ];
  const source = weekly ? rows(db, 'leaderboardSnapshots') : users(db);
  const query = (extra: object[]) => source.aggregate([...pipeline, ...extra]).toArray();
  const own = (await query([{ $match: { publicId: p.publicId } }]))[0];
  // Rank counts and cursor pages must use exactly the same tie breakers.
  function relative(
    level: number,
    stars: number,
    achieved: Date,
    publicId: string,
    before: boolean,
  ) {
    const higher = before ? '$gt' : '$lt';
    const earlier = before ? '$lt' : '$gt';
    const same = weekly ? {} : { level };
    return {
      $or: [
        ...(weekly ? [] : [{ level: { [higher]: level } }]),
        { ...same, stars: { [higher]: stars } },
        { ...same, stars, achieved: { [earlier]: achieved } },
        { ...same, stars, achieved, publicId: { [earlier]: publicId } },
      ],
    };
  }
  const count = async (match: object) =>
    Number((await query([{ $match: match }, { $count: 'n' }]))[0]?.n ?? 0);
  const totalPlayers = await count({});
  const rank = own
    ? 1 + (await count(relative(own.level, own.stars, own.achieved, p.publicId, true)))
    : 0;
  const currentPlayer = own
    ? {
        ...visible(p),
        ...(weekly ? {} : { level: own.level }),
        stars: own.stars,
        rank,
        isCurrentPlayer: true,
      }
    : null;
  let offset = kind === 'around-me' ? Math.max(0, rank - 1 - Math.floor(limit / 2)) : 0;
  const stages: object[] = [];
  if (cursor) {
    const str = Buffer.from(cursor, 'base64url').toString();
    const format = weekly
      ? /^[\da-f]{64}:\d{1,4}:\d{13}:[\da-f]{24}$/
      : /^[\da-f]{64}:\d{1,4}:\d{1,4}:\d{13}:[\da-f]{24}$/;
    check(format.test(str), 400, 'INVALID_CURSOR');
    const parts = str.split(':');
    if (weekly) parts.splice(1, 0, '0');
    const [tag, level, s, t, id] = parts as [string, string, string, string, string];
    check(tag === scope, 400, 'INVALID_CURSOR');
    const after = relative(+level, +s, new Date(+t), id, false);
    offset = totalPlayers - (await count(after));
    stages.push({ $match: after });
  }
  stages.push({ $sort: weekly ? ranking : { level: -1, ...ranking } });
  if (!cursor && offset) stages.push({ $skip: offset });
  const list =
    kind === 'me'
      ? []
      : await query([
          ...stages,
          { $limit: limit + 1 },
          {
            $project: { publicId: 1, displayName: 1, avatarId: 1, level: 1, stars: 1, achieved: 1 },
          },
        ]);
  const hasMore = list.length > limit,
    last = list[limit - 1];
  const players = list
    .slice(0, limit)
    .map(({ publicId, displayName, avatarId, level, stars }, i) => ({
      publicId,
      displayName,
      avatarId,
      stars,
      ...(weekly ? {} : { level }),
      rank: offset + i + 1,
      isCurrentPlayer: p.publicId === publicId,
    }));
  return {
    players,
    currentPlayer,
    totalPlayers,
    hasMore,
    nextCursor:
      hasMore && last
        ? Buffer.from(
            [
              scope,
              ...(weekly ? [] : [last.level]),
              last.stars,
              +last.achieved,
              last.publicId,
            ].join(':'),
          ).toString('base64url')
        : null,
  };
}
export async function facebook(db: Db, p: Player, body: unknown) {
  const { accessToken } = z.strictObject({ accessToken: z.string().min(10).max(4096) }).parse(body);
  const app = process.env.HOURGLASS_FACEBOOK_APP_ID,
    secret = process.env.HOURGLASS_FACEBOOK_APP_SECRET,
    version = process.env.HOURGLASS_GRAPH_VERSION;
  check(app && secret && version && /^v\d+\.\d+$/.test(version), 503, 'FACEBOOK_UNAVAILABLE');
  check(p.settings.facebook, 403, 'FACEBOOK_DENIED');
  const graph = async (path: string, token: string) => {
    const response = await fetch('https://graph.facebook.com/' + version + '/' + path, {
      headers: { Authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    });
    check(
      response.ok,
      response.status >= 500 ? 503 : 403,
      response.status >= 500 ? 'FACEBOOK_UNAVAILABLE' : 'FACEBOOK_DENIED',
    );
    return response.json();
  };
  const info = z
    .object({ is_valid: z.boolean(), app_id: key, user_id: key, scopes: z.array(key) })
    .parse(
      z
        .object({ data: z.unknown() })
        .parse(
          await graph(
            'debug_token?input_token=' + encodeURIComponent(accessToken),
            app + '|' + secret,
          ),
        ).data,
    );
  const linked = (await getAuth(firebase()).getUser(p._id)).providerData.find(
    (v) => v.providerId === 'facebook.com',
  );
  check(
    info?.is_valid &&
      info.app_id === app &&
      linked &&
      linked.uid === info.user_id &&
      info.scopes?.includes('user_friends'),
    403,
    'FACEBOOK_DENIED',
  );
  const ids: string[] = [];
  let after = '';
  for (let i = 0; i < 50; i++) {
    const page = z
      .object({
        data: z.array(z.object({ id: key })),
        paging: z
          .object({ next: z.string().optional(), cursors: z.object({ after: z.string() }) })
          .optional(),
      })
      .parse(await graph('me/friends?fields=id&limit=100' + after, accessToken));
    ids.push(
      ...z
        .array(z.object({ id: key }))
        .parse(page.data)
        .map((v) => hash(v.id)),
    );
    if (!page.paging?.next) break;
    after = '&after=' + encodeURIComponent(page.paging.cursors.after);
  }
  await users(db).updateOne(
    { _id: p._id, active: true, 'settings.facebook': true },
    { $set: { meta: hash(linked.uid), matches: ids } },
  );
  return metaFriends(db, p, ids);
}
export async function metaFriends(db: Db, p: Player, ids?: string[]) {
  const matches = ids ?? (p as Player & { matches?: string[] }).matches;
  if (!p.settings.facebook) return { state: 'denied', players: [] };
  if (!matches) return { state: 'unavailable', players: [] };
  const players = (
    await users(db)
      .find({
        meta: { $in: matches },
        active: true,
        'settings.facebook': true,
        _id: { $nin: [p._id, ...(await blocked(db, p))] },
      })
      .toArray()
  ).map(visible);
  return { state: players.length ? 'available' : 'empty', players };
}
export async function blocked(db: Db, p: Player) {
  return (await rows(db, 'friendships').find({ members: p._id, state: 'blocked' }).toArray())
    .flatMap((l) => l.members as string[])
    .filter((u) => u !== p._id);
}
