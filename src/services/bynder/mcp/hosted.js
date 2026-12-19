import mongoose from 'mongoose-bynder';
import { createHash } from 'node:crypto';
import { createBynderSession, initializeBynder } from '../router.js';
import { application } from './server.js';
import { repository } from './store.js';

export async function grantStorage(db, origin) {
  const collection = db.collection('bynder_mcp_oauth');
  await collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await collection.createIndex({ origin: 1, owner: 1, namespace: 1, expiresAt: 1 });
  return (namespace) => {
    const id = (token) =>
      createHash('sha256')
        .update(JSON.stringify([origin, namespace, token]))
        .digest('hex');
    const active = (token) => ({ _id: id(token), expiresAt: { $gt: new Date() } });
    return {
      async get(token) {
        return (await collection.findOne(active(token)))?.value;
      },
      async extend(token, seconds) {
        await collection.updateOne(active(token), {
          $set: { expiresAt: new Date(Date.now() + seconds * 1000) },
        });
      },
      async take(token) {
        return (await collection.findOneAndDelete(active(token), { includeResultMetadata: false }))
          ?.value;
      },
      async drop(token) {
        await collection.deleteOne({ _id: id(token) });
      },
      async set(token, value, seconds) {
        await collection.insertOne({
          _id: id(token),
          origin,
          namespace,
          owner: value.extra?.owner ?? value.owner ?? null,
          value,
          expiresAt: new Date(Date.now() + seconds * 1000),
        });
      },
    };
  };
}

export async function hosted(origin) {
  await initializeBynder();
  const db = mongoose.connection.db;
  const exists = async (id) =>
    typeof id === 'string' &&
    /^[a-f0-9]{24}$/i.test(id) &&
    (await db
      .collection('users')
      .findOne({ _id: new mongoose.Types.ObjectId(id) }, { projection: { _id: 1 } }));
  return application(
    origin,
    async (owner) => {
      if (!(await exists(owner))) throw Error('Bynder account unavailable');
      return repository(owner);
    },
    async (_, req) => {
      const account = req.session?.passport?.user;
      if (account?.service === 'bynder' && (await exists(account.id))) return account.id;
      return false;
    },
    await grantStorage(db, origin),
    await createBynderSession(),
  );
}
