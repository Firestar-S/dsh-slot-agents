import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnchorStore } from '../../src/store/anchor.js';
import { SlotStore, SlotStoreIntegrityError } from '../../src/store/slot-store.js';

function fakeDomain() {
  const tables = { roots: new Map(), keys: new Map() };
  return {
    tables,
    table(name) {
      const map = tables[name];
      return { get: (key) => map.get(key), put: async (key, value) => { map.set(key, value); }, entries: () => map.entries(), keys: () => map.keys(), size: map.size };
    },
    async close() {},
  };
}

test('slot content lives in the workspace while the key and head stay in the anchor', async (t) => {
  const ws = await mkdtemp(join(tmpdir(), 'slot-anchor-'));
  t.after(() => rm(ws, { recursive: true, force: true }));
  const domain = fakeDomain();
  const anchor = new AnchorStore(domain);
  const rootId = 'root-a';
  const key = await anchor.ensureKey(rootId);
  const store = await SlotStore.initialize({ workspace: ws, rootId, key, anchor });
  await store.transaction((tx) => tx.put('task', 'task-1', { objective: 'anchored' }));
  const head = store.snapshot().head;
  store.close();
  assert.deepEqual(await anchor.read(rootId), { generation: 2, head });
  assert.equal(domain.tables.roots.size, 1);
  assert.equal(domain.tables.keys.size, 1);

  const reopened = await SlotStore.open({ workspace: ws, rootId, key: await anchor.key(rootId), anchor });
  assert.deepEqual(await reopened.active('task', 'task-1'), { objective: 'anchored' });
  reopened.close();

  await anchor.write(rootId, { generation: 2, head: 'f'.repeat(64) });
  await assert.rejects(SlotStore.open({ workspace: ws, rootId, key, anchor }), SlotStoreIntegrityError);
});
