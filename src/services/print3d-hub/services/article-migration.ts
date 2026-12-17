import { readFile } from 'node:fs/promises';
import path from 'node:path';
import Article from '../models/Article';
import { uploadImageToSpaces } from '../../../lib/spaces-storage.js';
import { logger } from '../../../lib/logger.js';

// Only modify legacy records. No inserts, date changes or overwriting concurrent edits.
export async function migrateArticles() {
  await Article.updateMany(
    { isSample: true, status: 'published' },
    { $set: { status: 'draft' } },
    { timestamps: false },
  );
  const records = await Article.find(
    { coverImageUrl: /\/blog\/[a-z0-9-]+\.webp$/ },
    'coverImageUrl',
  );
  for (const doc of records) {
    const { coverImageUrl } = doc;
    try {
      const file = path.basename(coverImageUrl);
      const bytes = await readFile(path.join(__dirname, '../blog', file));
      const { url } = await uploadImageToSpaces('blueprint', bytes, 'image/webp', file);
      const check = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!check.ok || !bytes.equals(Buffer.from(await check.arrayBuffer())))
        throw new Error('Public cover verification failed');
      await Article.updateOne(
        { _id: doc._id, coverImageUrl },
        { $set: { coverImageUrl: url } },
        { timestamps: false },
      );
    } catch (error) {
      logger.error('Blueprint cover migration failed for ' + doc.id, error);
    }
  }
}
