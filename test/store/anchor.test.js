import test from 'node:test';
import assert from 'node:assert/strict';
import { AnchorStore, anchorDomainSpec } from '../../src/store/anchor.js';

function fakeDomain() {
  const tables = { roots: new Map(), keys: new Map() };
  const domain = {
    tables,
    closed: 0,
    table(name) {
      assert.ok(Object.hasOwn(tables, name), `declared table ${name}`);
      const map = tables[name];
      return {
        get: (key) => map.get(key),
        put: async (key, value) => { map.set(key, value); },
        entries: () => map.entries(),
        keys: () => map.keys(),
        size: map.size,
      };
    },
    async close() { domain.closed++; },
  };
  return domain;
}

test('the anchor domain declares roots and keys and nothing else', () => {
  assert.equal(anchorDomainSpec.name, 'slot_agents_anchor');
  assert.deepEqual(Object.keys(anchorDomainSpec.tables).sort(), ['keys', 'roots']);
  assert.match(anchorDomainSpec.name, /^[a-z][a-z0-9_]*$/);
});

test('anchor writes are compare-and-set when an expected generation is given', async () => {
  const anchor = new AnchorStore(fakeDomain());
  await anchor.write('root-a', { generation: 1, head: 'a'.repeat(64) }, { expected: 0 });
  assert.deepEqual(await anchor.read('root-a'), { generation: 1, head: 'a'.repeat(64) });
  await anchor.write('root-a', { generation: 2, head: 'b'.repeat(64) }, { expected: 1 });
  // A stale writer that still believes generation 1 owns the root must fail.
  await assert.rejects(anchor.write('root-a', { generation: 2, head: 'c'.repeat(64) }, { expected: 1 }), /moved from generation 1 to 2/);
  assert.deepEqual(await anchor.read('root-a'), { generation: 2, head: 'b'.repeat(64) });
});

test('expected writes serialize check and delayed put across wrappers sharing a domain', async () => {
  const domain = fakeDomain();
  const table = domain.table.bind(domain);
  domain.table = name => {
    const underlying = table(name);
    return {
      ...underlying,
      put: async (key, value) => {
        await new Promise(resolve => setImmediate(resolve));
        return underlying.put(key, value);
      },
    };
  };
  const first = new AnchorStore(domain);
  const second = new AnchorStore(domain);
  await first.write('root-a', { generation: 1, head: 'a'.repeat(64) });
  const outcomes = await Promise.allSettled([
    first.write('root-a', { generation: 2, head: 'b'.repeat(64) }, { expected: 1 }),
    second.write('root-a', { generation: 2, head: 'c'.repeat(64) }, { expected: 1 }),
  ]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  assert.match(outcomes.find(result => result.status === 'rejected').reason.message, /moved from generation 1 to 2/);
  assert.deepEqual(await first.read('root-a'), { generation: 2, head: 'b'.repeat(64) });
});

test('a failed anchor write releases its serialization queue', async () => {
  const domain = fakeDomain();
  const table = domain.table.bind(domain);
  let fail = true;
  domain.table = name => {
    const underlying = table(name);
    return { ...underlying, put: async (key, value) => {
      if (name === 'roots' && fail) { fail = false; throw new Error('put failed'); }
      return underlying.put(key, value);
    } };
  };
  const anchor = new AnchorStore(domain);
  await assert.rejects(anchor.write('root-a', { generation: 1, head: 'a'.repeat(64) }, { expected: 0 }), /put failed/);
  await anchor.write('root-a', { generation: 1, head: 'b'.repeat(64) }, { expected: 0 });
  assert.equal((await anchor.read('root-a')).head, 'b'.repeat(64));
});

test('one key per root is created once, even under concurrent starts', async () => {
  const domain = fakeDomain();
  const anchor = new AnchorStore(domain);
  const keys = await Promise.all(Array.from({ length: 8 }, () => anchor.ensureKey('root-a')));
  assert.equal(new Set(keys).size, 1);
  assert.match(keys[0], /^[0-9a-f]{64}$/);
  assert.equal(await anchor.key('root-a'), keys[0]);
  assert.equal(await anchor.key('root-b'), null);
  const other = await anchor.ensureKey('root-b');
  assert.notEqual(other, keys[0]);
});

test('the anchor head round-trips and is absent before the first commit', async () => {
  const anchor = new AnchorStore(fakeDomain());
  assert.equal(await anchor.read('root-a'), null);
  await anchor.write('root-a', { generation: 1, head: 'a'.repeat(64) });
  assert.deepEqual(await anchor.read('root-a'), { generation: 1, head: 'a'.repeat(64) });
});

test('closing the anchor closes the underlying domain exactly once', async () => {
  const domain = fakeDomain();
  const anchor = new AnchorStore(domain);
  await anchor.close();
  assert.equal(domain.closed, 1);
});
