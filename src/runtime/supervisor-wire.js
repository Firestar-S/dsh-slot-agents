import { createHash } from 'node:crypto';

// Derived per live seat. Never mutate the envelope used by inspect_assignment.
const snapshots = new WeakMap();

export function supervisorWire(member, value, roster) {
  const agentSeats = roster.agentSeats.map(seat => Object.fromEntries(
    Object.entries(seat).filter(([key, v]) => v !== null && !(key === 'packageTools' && !v.length))));
  const message = { ...value, roster: { ...roster, agentSeats } };
  const inputs = value.inputs;
  const returning = inputs?.workId && inputs.workResult && inputs.originalInputs;
  const base = returning ? inputs.originalInputs : inputs;
  if (value.purpose !== 'call' || !Array.isArray(base?.positions)) return message;

  const key = createHash('sha256').update(JSON.stringify([value.assignment?.callId, base.positions,
    base.skillInstructions, value.positionContext, value.outputContract,
    roster.agentSeats.map(s => [s.agentId, s.position, s.packageTools])])).digest('hex');
  const last = snapshots.get(member);
  const delta = returning && last?.key === key && last.count < 5;
  const projected = { ...base };
  if (delta) {
    delete projected.positions;
    delete projected.skillInstructions;
    delete message.positionContext;
    delete message.outputContract;
  } else {
    projected.positions = base.positions.map(({ nativeToolContracts, context, ...spec }) => ({
      ...spec,
      ...(context && context !== value.positionContext ? {
        context: context.split('\n').find(line => line.startsWith('你是'))?.split('。')[0] || context.slice(0, 120),
      } : {}),
      ...(nativeToolContracts ? { nativeTools: nativeToolContracts.map(t => t.name) } : {}),
    }));
  }
  message.inputs = returning ? { ...inputs, originalInputs: projected } : projected;
  message.contextMode = delta ? 'delta' : 'snapshot';
  message.recovery = 'After compaction or if missing instructions, skill details, full position/tool schemas or output contract, call inspect_assignment before proceeding. Roster is current; omitted seat fields are empty.';
  snapshots.set(member, { key, count: delta ? last.count + 1 : 0 });
  return message;
}
