import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { Passport, Strategy } from 'passport';
import type { Request, RequestHandler } from 'express';
import { day, database, check, hash, users, rows, name, fresh, Failure, atomic } from './model.js';
const providers = ['apple.com', 'google.com', 'facebook.com', 'password'];
export function firebaseOptions(projectId: string, encoded?: string) {
  if (!encoded) return { projectId };
  try {
    const account = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    if (account.type === 'service_account' && account.project_id === projectId)
      return { projectId, credential: cert(account) };
  } catch {
    // Never log credential parser errors or private key material.
  }
  throw new Failure(503, 'HOURGLASS_AUTH_UNAVAILABLE');
}
export function firebase() {
  const projectId = process.env.HOURGLASS_FIREBASE_PROJECT_ID;
  check(projectId, 503, 'HOURGLASS_AUTH_UNAVAILABLE');
  return (
    getApps().find((a) => a.name === 'hourglass-sand-sort') ??
    initializeApp(
      firebaseOptions(projectId, process.env.HOURGLASS_FIREBASE_CREDENTIALS_BASE64),
      'hourglass-sand-sort',
    )
  );
}
async function tokenIdentity(req: Request) {
  const app = firebase(),
    token = /^Bearer ([\w.-]{1,8192})$/i.exec(req.get('authorization') ?? '')?.[1];
  check(token, 401, 'HOURGLASS_SIGN_IN_REQUIRED');
  const identity = await getAuth(app)
    .verifyIdToken(token, true)
    .catch((e: { code: string }) => {
      if (
        [
          'argument-error',
          'invalid-id-token',
          'id-token-expired',
          'id-token-revoked',
          'user-disabled',
          'user-not-found',
        ].includes(e.code?.replace('auth/', ''))
      )
        throw new Failure(401, 'HOURGLASS_VERIFIED_SIGN_IN_REQUIRED');
      throw e;
    });
  const provider = identity.firebase.sign_in_provider;
  check(
    identity.aud === app.options.projectId &&
      identity.iss === 'https://securetoken.google.com/' + identity.aud &&
      identity.exp > Date.now() / 1000 &&
      providers.includes(provider),
    401,
    'HOURGLASS_VERIFIED_SIGN_IN_REQUIRED',
  );
  return { identity, digest: hash(token) };
}
export async function verify(req: Request) {
  const result = await tokenIdentity(req);
  check(
    result.identity.firebase.sign_in_provider !== 'password' || result.identity.email_verified,
    401,
    'HOURGLASS_VERIFIED_SIGN_IN_REQUIRED',
  );
  return result;
}
export async function verificationIdentity(req: Request) {
  const { identity, digest } = await tokenIdentity(req);
  check(
    identity.firebase.sign_in_provider === 'password' &&
      identity.email_verified === false &&
      identity.email,
    403,
    'VERIFICATION_NOT_REQUIRED',
  );
  check(
    !(await rows(await database(), 'revoked').findOne({ _id: digest })),
    401,
    'SESSION_REVOKED',
  );
  return { uid: identity.uid, email: identity.email };
}
class FirebaseStrategy extends Strategy {
  override authenticate(req: Request) {
    void verify(req).then(
      (result) => this.success({ ...result, _id: result.identity.uid }),
      (e) => this.error(e),
    );
  }
}
const passport = new Passport();
passport.use('hourglass', new FirebaseStrategy());
export const authenticate: RequestHandler = (req, res, next) =>
  passport.authenticate(
    'hourglass',
    { session: false },
    (err: unknown, result: Awaited<ReturnType<typeof verify>>) => {
      if (err) return next(err);
      res.locals.identity = result.identity;
      res.locals.digest = result.digest;
      next();
    },
  )(req, res, next);
export async function register(identity: DecodedIdToken, digest: string) {
  const db = await database(),
    uid = identity.uid;
  check(!(await rows(db, 'revoked').findOne({ _id: digest })), 401, 'SESSION_REVOKED');
  let p = await users(db).findOne({ _id: uid });
  if (!p) {
    const mode = process.env.HOURGLASS_FIRESTORE_MODE;
    check(mode === 'empty' || mode === 'import', 503, 'MIGRATION_MODE_REQUIRED');
    const old =
      mode === 'import'
        ? (await getFirestore(firebase()).collection('hourglassPlayers').doc(uid).get()).data()
        : undefined;
    const player = fresh(uid, name.safeParse(old?.displayName).data);
    if (old?.createdAt?.toDate) player.createdAt = old.createdAt.toDate();
    p = await atomic(db, async (session) => {
      const existing = await users(db).findOne({ _id: uid }, { session });
      if (existing) return existing;
      await users(db).insertOne(player, { session });
      await rows(db, 'inbox').insertOne(
        {
          _id: hash('welcome:' + uid),
          uid,
          type: 'welcome',
          time: new Date(),
          expires: new Date(Date.now() + 365 * day),
          read: false,
        },
        { session },
      );
      await rows(db, 'transactions').insertOne(
        {
          _id: hash('opening:' + uid),
          uid,
          operationId: 'opening',
          before: 0,
          after: 100,
          amount: 100,
          source: 'opening',
          item: '',
          type: 'credit',
          time: new Date(),
        },
        { session },
      );
      return player;
    }).catch(async (e) => {
      if (e?.code !== 11000) throw e;
      return users(db).findOne({ _id: uid });
    });
  }
  check(p && p.active && !p.deleting, 403, 'ACCOUNT_UNAVAILABLE');
  return p;
}
export async function remove(identity: DecodedIdToken) {
  check(identity.auth_time >= Date.now() / 1000 - 300, 401, 'RECENT_AUTH_REQUIRED');
  const db = await database(),
    uid = identity.uid;
  await users(db).updateOne({ _id: uid }, { $set: { deleting: true, active: false } });
  if (process.env.HOURGLASS_FIRESTORE_MODE === 'import')
    await getFirestore(firebase()).collection('hourglassPlayers').doc(uid).delete();
  await atomic(db, async (session) => {
    await rows(db, 'mailLimits').deleteOne({ _id: 'account:' + uid }, { session });
    for (const n of [
      'levelResults',
      'transactions',
      'inbox',
      'devices',
      'analyticsEvents',
      'verificationMail',
      'attempts',
      'operations',
      'leaderboardSnapshots',
      'revoked',
      'dailyRewards',
      'missions',
      'progress',
      'friendships',
      'analyticsDaily',
    ]) {
      await rows(db, n).deleteMany(
        { $or: [{ uid }, { members: uid }, { sender: uid }] },
        { session },
      );
    }
    await rows(db, 'purchases').updateMany(
      { uid },
      { $unset: { uid: 1 }, $set: { deleted: true } },
      { session },
    );
  });
  try {
    await getAuth(firebase()).deleteUser(uid);
  } catch (e) {
    if ((e as { code: string }).code !== 'auth/user-not-found') throw e;
  }
  await users(db).deleteOne({ _id: uid, deleting: true });
}
