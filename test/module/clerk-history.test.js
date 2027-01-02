import test from 'node:test';
import assert from 'node:assert/strict';
import { ClerkHistory, historyWindow } from '../../src/runtime/clerk-history.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { sha256 } from '../../src/store/canonical.js';
const NOW = 1800000000000, DAY = 86400000;
function fixture({ maxSessions, maxMatches, fail = false, sessionIds = new Set(['old-session', 'new-session']), since } = {}) {
  const rows = [
    { sessionId: 'old-session', seq: 1, time: NOW - 100, type: 'user/message', surface: 'shadowed', text: 'archived request' },
    { sessionId: 'old-session', seq: 2, time: NOW - DAY, type: 'assistant/message', surface: 'shadowed', text: 'archived answer' },
    { sessionId: 'old-session', seq: 3, time: NOW - DAY - 1, type: 'assistant/message', surface: 'shadowed', text: 'too old' },
    { sessionId: 'new-session', seq: 1, time: NOW, type: 'tool/result', surface: 'current', text: 'exact boundary' },
    { sessionId: 'new-session', seq: 2, time: NOW + 1, type: 'tool/result', surface: 'current', text: 'future' },
    { sessionId: 'sibling', seq: 1, time: NOW - 50, type: 'user/message', surface: 'current', text: 'another root task' },
  ];
  const filtersSeen = [];
  const service = {
    async filterSessions(filters) {
      filtersSeen.push(filters);
      return [{ header: { id: 'old-session', cwd: '/work', createdAt: NOW - 10 * DAY } }, { header: { id: 'new-session', cwd: '/work', createdAt: NOW } },
        { header: { id: 'sibling', cwd: '/work', createdAt: NOW - 1000 } }, { header: { id: 'foreign', cwd: '/other' } }];
    },
    async filterEvents(id, filters) {
      if (fail) throw new Error('corrupt source');
      filtersSeen.push(filters);
      const time = filters.find(filter => filter.kind === 'time');
      const text = filters.find(filter => filter.kind === 'text')?.text;
      return rows.filter(row => row.sessionId === id && row.time >= time.from && row.time <= time.to && (!text || row.text.toLowerCase().includes(text.toLowerCase())));
    },
    async readEvent({ sessionId, seq, before, after }) {
      assert.equal(before, 0); assert.equal(after, 0);
      const row = rows.find(row => row.sessionId === sessionId && row.seq === seq);
      const message = { content: [{ type: 'text', text: row.text }] };
      return { session: { id: sessionId, cwd: '/work' }, target: { seq, time: row.time, type: row.type, data: row.type === 'user/message' ? message : { message } } };
    },
  };
  const history = new ClerkHistory({ sessionQuery: service }, { workspace: '/work', rootId: 'current-root', sessionIds, since,
    now: () => NOW, ...(maxSessions ? { maxSessions } : {}), ...(maxMatches ? { maxMatches } : {}) });
  return { rows, service, history, filtersSeen };
}
test('default history window is exact rolling 24h and validates explicit ranges safely', () => {
  assert.deepEqual(historyWindow({ now: NOW }), { from: NOW - DAY, to: NOW });
  assert.deepEqual(historyWindow({ to: NOW - DAY, now: NOW }), { from: NOW - 2 * DAY, to: NOW - DAY });
  assert.deepEqual(historyWindow({ from: 1, to: 2, now: NOW }), { from: 1, to: 2 });
  for (const value of [{ from: '2026-11-26' }, { from: NaN }, { from: -1 }, { from: NOW, to: NOW - 1 }, { to: NOW + 1 }, { to: Infinity }]) assert.throws(() => historyWindow({ ...value, now: NOW }));
});
test('history reads workspace event times including old-session shadowed events, never created-at or current-only', async () => {
  const { history, filtersSeen } = fixture();
  const result = await history.search({});
  assert.equal(result.cards.length, 3);
  assert.deepEqual(result.cards.map(card => card.time), [NOW, NOW - 100, NOW - DAY]);
  assert.ok(result.cards.some(card => card.sessionId === 'old-session' && card.surface === 'shadowed'));
  assert.ok(filtersSeen.every(filters => !filters.some(filter => filter.kind === 'created-at' || filter.kind === 'surface')));
  assert.equal(result.coverage.totalSessions, 2);
});
test('search continuation freezes time and exact reads require visible receipts and full paged content', async () => {
  const { history, rows } = fixture();
  rows[0].text = 'word '.repeat(200).trim();
  const result = await history.search({ query: 'word', limit: 1 });
  const card = result.cards[0];
  assert.equal(history.validateSources([result.receiptId], [card]), false);
  const first = await history.read({ receiptId: result.receiptId, sessionId: card.sessionId, seq: card.seq, limit: 600 });
  assert.equal(first.complete, false);
  assert.equal(history.receipt(result.receiptId).sources[0].readComplete, false, '600-char snippets are not a full source');
  assert.equal(history.validateSources([result.receiptId], [card]), false);
  await history.read({ receiptId: result.receiptId, sessionId: card.sessionId, seq: card.seq, offset: 600, limit: 600 });
  assert.equal(history.validateSources([result.receiptId], [card]), true);
  assert.equal(history.receipt(result.receiptId).sources[0].readComplete, true);
  const next = await history.search({ receiptId: result.receiptId, offset: 1, limit: 1 });
  assert.deepEqual(next.window, result.window);
  await assert.rejects(history.search({ offset: 1 }), /receiptId/);
  await assert.rejects(history.read({ receiptId: result.receiptId, sessionId: 'foreign', seq: 1 }), /not seen/);
});
test('exact read follows a scoped session across directory moves and rejects changed content, identity or hash', async () => {
  const { history, service, rows } = fixture();
  const result = await history.search({ query: 'archived' });
  const card = result.cards[0];
  const target = service.readEvent;
  service.readEvent = async args => ({ ...await target(args), session: { id: args.sessionId, cwd: '/another-directory' } });
  const moved = await history.read({ receiptId: result.receiptId, sessionId: card.sessionId, seq: card.seq });
  assert.ok(moved.content.includes('archived'));
  rows.find(row => row.sessionId === card.sessionId && row.seq === card.seq).text += 'tampered';
  service.readEvent = target;
  await assert.rejects(history.read({ receiptId: result.receiptId, sessionId: card.sessionId, seq: card.seq }), /content mismatch/);
  service.readEvent = async args => ({ ...await target(args), session: { id: 'foreign-session', cwd: '/work' } });
  await assert.rejects(history.read({ receiptId: result.receiptId, sessionId: card.sessionId, seq: card.seq }), /identity mismatch/);
  assert.equal(history.validateSources([result.receiptId], [{ ...card, hash: sha256('fabricated') }]), false);
});
test('bounded scans and backend failures stay incomplete, not authoritative absence', async () => {
  for (const opts of [{ maxSessions: 1 }, { maxMatches: 1 }, { fail: true }]) {
    const { history } = fixture(opts);
    const result = await history.search({});
    assert.equal(result.coverage.complete, false);
    if (opts.fail) assert.equal(result.errors.length, 2);
    else assert.equal(result.coverage.truncated, true);
  }
});
test('query text is forwarded as literal data without regex/FTS interpolation and off-page read is refused', async () => {
  const { history, filtersSeen } = fixture();
  await history.search({ query: '" OR * - regex[.*]' });
  assert.ok(filtersSeen.some(filters => filters.some(filter => filter.kind === 'text' && filter.text === '" OR * - regex[.*]')));
  const listing = await history.search({ limit: 1 });
  const hidden = history.receipt(listing.receiptId).cards[1];
  await assert.rejects(history.read({ receiptId: listing.receiptId, sessionId: hidden.sessionId, seq: hidden.seq }), /not seen/);
  const next = await history.search({ receiptId: listing.receiptId, offset: 1, limit: 1 });
  assert.equal(next.cards[0].seq, hidden.seq);
  await history.read({ receiptId: listing.receiptId, sessionId: hidden.sessionId, seq: hidden.seq });
});

test('witness-session read reaches one exact worker session without a workspace scan or default window', async () => {
  const { history, filtersSeen } = fixture();
  const result = await history.searchSession({ sessionId: 'old-session' });
  assert.equal(result.coverage.scope, 'witness-session');
  assert.equal(result.coverage.sessionId, 'old-session');
  assert.deepEqual(result.cards.map(card => card.seq), [1, 2, 3], 'old events outside the rolling day remain reachable by session id');
  assert.equal(filtersSeen.some(entry => Array.isArray(entry) && entry.some(filter => filter.kind === 'cwd')), false, 'no workspace session scan');
  const card = result.cards.find(item => item.seq === 3);
  const read = await history.read({ receiptId: result.receiptId, sessionId: 'old-session', seq: card.seq, limit: 8000 });
  assert.equal(read.content, 'too old');
  assert.equal(read.untrusted, true);
});

test('root history never scans a sibling session from the same workspace', async () => {
  const { history } = fixture();
  const result = await history.search({});
  assert.equal(result.coverage.scope, 'root-history');
  assert.equal(result.coverage.rootId, 'current-root');
  assert.equal(result.coverage.totalSessions, 2);
  assert.equal(result.cards.some(card => card.sessionId === 'sibling'), false, 'another root task is out of scope');
  await assert.rejects(history.searchSession({ sessionId: 'sibling' }), /outside the current root/);
});

test('root history starts from the root record when a since is supplied', async () => {
  const since = NOW - 2 * DAY;
  const { history } = fixture({ since });
  const result = await history.search({});
  assert.equal(result.window.from, since);
  assert.equal(result.window.to, NOW);
  assert.ok(result.cards.some(card => card.sessionId === 'old-session' && card.seq === 2), 'the whole root lifetime is searchable');
});

test('root history scope is derived from durable root references, never the workspace', () => {
  const record = {
    sessions: [{ id: 'live-supervisor' }],
    deliveries: [{ sessionId: 'retired-agent' }, { sessionId: 'clerk' }],
    moduleCalls: [{ witnessSessionId: 'witness-entry', assignments: [{ witnessSessionId: 'witness-work' }] }],
    interactions: [{ header: { from: { id: 'parent-supervisor' }, to: { id: 'child-team' } } }],
    requests: [{ from: 'child-supervisor', to: 'root' }],
  };
  const ids = ModuleRuntime.prototype.rootSessionIds({ id: 'root', record });
  for (const id of ['root', 'live-supervisor', 'retired-agent', 'clerk', 'witness-entry', 'witness-work', 'parent-supervisor', 'child-team', 'child-supervisor']) {
    assert.equal(ids.has(id), true, `${id} belongs to the root`);
  }
  assert.equal(ids.has('other-root-session'), false, 'a sibling root session is never in scope');
});

test('an exact addressed history reference is readable without a prior search receipt', async () => {
  const { history } = fixture();
  const exact = await history.readExact({ sessionId: 'old-session', seq: 2 });
  assert.equal(exact.complete, true);
  assert.match(exact.content, /archived answer/);
  await assert.rejects(history.readExact({ sessionId: 'old-session', seq: 99 }), /was not found/);
  await assert.rejects(history.readExact({ sessionId: 'foreign', seq: 1 }), /outside the current root/);
});
