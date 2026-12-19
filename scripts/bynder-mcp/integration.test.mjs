import test from 'node:test';
import assert from 'node:assert/strict';
import { check } from './check.mjs';
test('OAuth discovery, denial, PKCE, token rotation and authenticated MCP calls', async () => {
  let saved;
  await check({ create_note: async (input) => (saved = input) }, async (client) => {
    const add = (args) => client.callTool({ name: 'create_note', arguments: args });
    assert.ok((await add({ title: ' ', content: 'invalid' })).isError);
    assert.equal(saved, undefined);
    const result = await add({ title: 'Test', content: 'Hello' });
    assert.deepEqual(result.structuredContent.result, { title: 'Test', content: 'Hello' });
  });
});
