import { console } from 'node:console';
import mongoose from 'mongoose-bynder';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { connect, repository } from '../../src/services/bynder/mcp/store.js';
import { check } from './check.mjs';
import { Note } from '../../src/services/bynder/db/models/Note.model.ts';
try {
  const userId = await connect();
  const title = 'Bynder MCP test ' + randomUUID();
  let created;
  try {
    await check(repository(userId), async (client) => {
      async function call(name, args) {
        const reply = await client.callTool({ name, arguments: args });
        assert.ok(!reply.isError, name + ' failed');
        return reply.structuredContent.result;
      }
      created = await call('create_note', { title, content: 'Hello <Bynder>' });
      assert.equal((await call('find_notes', { query: title }))[0]._id, created.id);
      assert.equal(
        await repository(String(new mongoose.Types.ObjectId())).read_note({ noteId: created.id }),
        null,
      );
      await call('append_note', { noteId: created.id, content: 'בדיקה' });
      assert.equal((await call('read_note', { noteId: created.id })).content, 'Hello <Bynder>\nבדיקה');
      console.log(
        'Verified authenticated note creation, search, account isolation, append and readback.',
      );
    });
  } finally {
    if (created) {
      const removed = await Note.deleteOne({
        _id: created.id,
        userId,
        title,
        content: { $in: ['Hello &lt;Bynder&gt;', 'Hello &lt;Bynder&gt;<br>בדיקה'] },
      });
      assert.equal(removed.deletedCount, 1);
      console.log('Removed only the temporary test note.');
    }
  }
} finally {
  await mongoose.disconnect();
}
