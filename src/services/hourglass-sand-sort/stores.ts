import { readFile } from 'node:fs/promises';
import { SignedDataVerifier, Environment } from '@apple/app-store-server-library';
import { GoogleAuth, OAuth2Client } from 'google-auth-library';
import { z } from 'zod';
import { check, hash, atomic, users, rows, ledger, database, type Player } from './model.js';
const env = process.env;
export function binding(p: Player) {
  const h = hash('hourglass:' + p.publicId);
  return {
    google: h,
    apple: [
      h.slice(0, 8),
      h.slice(8, 12),
      '4' + h.slice(13, 16),
      '8' + h.slice(17, 20),
      h.slice(20, 32),
    ].join('-'),
  };
}
export const receipt = z.strictObject({
  store: z.enum(['google', 'apple']),
  token: z.string().min(10).max(32000),
  sku: z.string().regex(/^[\w.-]{1,128}$/),
});
function environment() {
  const mode = env.HOURGLASS_STORE_ENV;
  check(mode === 'production' || mode === 'sandbox', 503, 'STORE_UNAVAILABLE');
  return mode;
}
async function apple() {
  const bundle = env.HOURGLASS_APPLE_BUNDLE_ID,
    roots = env.HOURGLASS_APPLE_ROOTS,
    appId = Number(env.HOURGLASS_APPLE_APP_ID);
  check(bundle && roots && appId, 503, 'STORE_UNAVAILABLE');
  return new SignedDataVerifier(
    await Promise.all(roots.split(',').map((f) => readFile(f))),
    true,
    environment() === 'production' ? Environment.PRODUCTION : Environment.SANDBOX,
    bundle,
    appId,
  );
}
async function google(sku: string, token: string) {
  const pkg = env.HOURGLASS_GOOGLE_PACKAGE;
  check(pkg, 503, 'STORE_UNAVAILABLE');
  const client = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/androidpublisher'] });
  const { data } = await client.request<{
    purchaseState: number;
    purchaseType?: number;
    obfuscatedExternalAccountId?: string;
    quantity?: number;
    productId?: string;
  }>({
    url:
      'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' +
      encodeURIComponent(pkg) +
      '/purchases/products/' +
      encodeURIComponent(sku) +
      '/tokens/' +
      encodeURIComponent(token),
    timeout: 8000,
  });
  check(
    (data.purchaseType === 0) === (environment() === 'sandbox') &&
      [0, 1].includes(data.purchaseState) &&
      (data.quantity ?? 1) === 1 &&
      (!data.productId || data.productId === sku),
    422,
    'INVALID_PURCHASE',
  );
  return { account: data.obfuscatedExternalAccountId, id: token, refund: data.purchaseState === 1 };
}
export async function purchase(input: unknown, p?: Player) {
  const { store, sku, token } = receipt.parse(input),
    mode = environment();
  const product = z
    .record(
      z.string(),
      z.strictObject({ coins: z.int().positive().max(1000000), usdCents: z.int().positive() }),
    )
    .parse(JSON.parse(env.HOURGLASS_STORE_PRODUCTS ?? '{}'));
  check(Object.hasOwn(product, sku), 422, 'UNKNOWN_PRODUCT');
  const proof =
    store === 'google'
      ? await google(sku, token)
      : await (async () => {
          const t = await (await apple()).verifyAndDecodeTransaction(token);
          check(
            t.productId === sku &&
              t.transactionId &&
              t.appAccountToken &&
              t.quantity === 1 &&
              t.type === 'Consumable',
            422,
            'INVALID_PURCHASE',
          );
          return { account: t.appAccountToken, id: t.transactionId, refund: !!t.revocationDate };
        })();
  const db = await database(),
    _id = hash(JSON.stringify([mode, store, proof.id]));
  return atomic(db, async (session) => {
    const c = rows(db, 'purchases'),
      prior = await c.findOne({ _id }, { session });
    if (!p && !prior) {
      if (proof.refund)
        await c.insertOne({ _id, sku, mode, store, refunded: true, time: new Date() }, { session });
      return { received: true };
    }
    if (prior?.deleted || (prior?.refunded && !prior.uid)) return { credited: 0, refunded: true };
    const player = await users(db).findOne(
      { _id: p?._id ?? prior?.uid, active: true },
      { session },
    );
    check(
      player &&
        proof.account === binding(player)[store] &&
        (!prior || (prior.uid === player._id && prior.sku === sku)),
      403,
      'PURCHASE_OWNER',
    );
    if (prior?.refunded || (prior && !proof.refund))
      return { credited: 0, refunded: !!prior.refunded };
    const amount = proof.refund ? -(prior?.coins ?? 0) : product[sku]!.coins;
    if (amount)
      await ledger(
        { db, p: player, session },
        'store:' + _id + ':' + proof.refund,
        proof.refund ? 'refund' : 'iap',
        amount,
        sku,
      );
    await c.updateOne(
      { _id },
      {
        $set: { uid: player._id, sku, mode, store, refunded: proof.refund, updated: new Date() },
        $setOnInsert: {
          time: new Date(),
          coins: product[sku]!.coins,
          usdCents: product[sku]!.usdCents,
        },
      },
      { upsert: true, session },
    );
    player.version++;
    await users(db).replaceOne({ _id: player._id }, player, { session });
    return { credited: amount, refunded: proof.refund };
  });
}
export async function webhook(store: string, body: unknown, authorization?: string) {
  if (store === 'apple') {
    const verifier = await apple();
    const n = await verifier.verifyAndDecodeNotification(
      z.object({ signedPayload: z.string() }).parse(body).signedPayload,
    );
    const token = n.data?.signedTransactionInfo;
    check(token, 422, 'INVALID_NOTIFICATION');
    const transaction = await verifier.verifyAndDecodeTransaction(token);
    return purchase({ store, token, sku: transaction.productId });
  }
  const audience = env.HOURGLASS_PUBSUB_AUDIENCE,
    email = env.HOURGLASS_PUBSUB_EMAIL;
  check(audience && email && authorization?.startsWith('Bearer '), 403, 'WEBHOOK_AUTH');
  const claims = (
    await new OAuth2Client().verifyIdToken({ idToken: authorization!.slice(7), audience })
  ).getPayload();
  check(claims?.email_verified && claims.email === email, 403, 'WEBHOOK_AUTH');
  const data = JSON.parse(
    Buffer.from(
      z.object({ message: z.object({ data: z.string() }) }).parse(body).message.data,
      'base64',
    ).toString(),
  );
  check(data.packageName === env.HOURGLASS_GOOGLE_PACKAGE, 403, 'PACKAGE');
  const n = data.oneTimeProductNotification ?? data.voidedPurchaseNotification;
  check(n && typeof n.purchaseToken === 'string', 422, 'INVALID_NOTIFICATION');
  const prior = await rows(await database(), 'purchases').findOne({
    _id: hash(JSON.stringify([environment(), store, n.purchaseToken])),
  });
  return purchase({ store, token: n.purchaseToken, sku: n.sku ?? prior?.sku });
}
