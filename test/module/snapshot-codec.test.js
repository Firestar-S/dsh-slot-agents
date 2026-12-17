import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeSnapshot, decodeSnapshot } from '../../src/store/snapshot-codec.js';

test('snapshot codec reads legacy and compact envelopes and rejects broken gzip', async () => {
  const small = { body: '历史记录' };
  assert.deepEqual(JSON.parse(await encodeSnapshot(small)), small);
  const large = { body: small.body.repeat(2000), mac: 'preserved' };
  assert.deepEqual(await decodeSnapshot(large), large);
  const packed = await encodeSnapshot(large);
  assert.ok(packed.length < 4096);
  const parsed = JSON.parse(packed);
  assert.deepEqual(await decodeSnapshot(parsed), large);
  await assert.rejects(decodeSnapshot({ ...parsed, data: parsed.data.slice(0, -12) }));
});
