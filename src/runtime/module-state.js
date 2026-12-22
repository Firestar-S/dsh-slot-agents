import { validateHistory } from './call-history.js';
import { clone } from '../store/canonical.js';
import { normalizeModuleSpec } from '../module/spec.js';
import { ModuleInstances } from './module-instances.js';
import { NativeLedger, emptyLedger } from './native-ledger.js';
import { ALL_ROLES } from '../core/roles.js';

export const MODULE_STATE_FORMAT = 'slot-agents/module-state';
export const MODULE_STATE_VERSION = 1;
export function emptyModuleRecord({ rootId, module, cwd = '', now = Date.now() }) {
  return { format: MODULE_STATE_FORMAT, version: MODULE_STATE_VERSION, rootId, module: normalizeModuleSpec(module), cwd,
    enabled: true, paused: false, pauseReason: null, userPaused: false, userPausedAt: null,
    moduleInstances: [], moduleCalls: [], sessions: [], deliveries: [], interactions: [], requests: [],
    ledger: emptyLedger(),
    createdAt: now, updatedAt: now };
}
export function validateModuleRecord(input) {
  const value = clone(input);
  if (value.format !== MODULE_STATE_FORMAT || ![1, 2].includes(value.version)) throw new Error('Unsupported native module runtime state');
  if (typeof value.rootId !== 'string' || !value.rootId) throw new Error('Invalid module root identity');
  normalizeModuleSpec(value.module);
  for (const field of ['enabled', 'paused']) if (typeof value[field] !== 'boolean') throw new Error(`Invalid ${field}`);
  if (value.userPaused !== undefined && typeof value.userPaused !== 'boolean') throw new Error('Invalid userPaused');
  for (const field of ['moduleInstances', 'moduleCalls', 'sessions', 'deliveries', 'interactions', 'requests']) if (!Array.isArray(value[field])) throw new Error(`Invalid ${field}`);
  // The constructor validates the complete instance and call graph once.
  new ModuleInstances(value);
  new NativeLedger(value).validate();
  validateHistory(value);
  const instanceIds = new Set(value.moduleInstances.map(item => item.id));
  const callIds = new Set(value.moduleCalls.map(item => item.id));
  const isolated = new Map(value.moduleCalls.filter(call => call.isolation).map(call => [call.id, call]));
  const witnesses = new Set();
  for (const call of isolated.values()) {
    if (!call.witnessSessionId) continue;
    if (witnesses.has(call.witnessSessionId)) throw new Error('Duplicate fresh session witness');
    witnesses.add(call.witnessSessionId);
  }
  const sessions = new Set();
  for (const session of value.sessions) {
    if (!session || typeof session.id !== 'string' || sessions.has(session.id)) throw new Error('Duplicate/invalid role session');
    if (!ALL_ROLES.includes(session.role)) throw new Error('Invalid role session kind');
    if (session.isolationCallId || session.explicitContext || witnesses.has(session.id)) {
      const call = isolated.get(session.isolationCallId);
      if (!call || session.role !== 'Agent' || session.id !== call.witnessSessionId || session.callId !== call.id ||
          session.instanceId !== call.instanceId || session.explicitContext !== (call.isolation.contextMode === 'explicit')) throw new Error('Invalid isolated session identity');
    }
    sessions.add(session.id);
    if (session.instanceId && !instanceIds.has(session.instanceId)) throw new Error('Orphan role session');
  }
  const deliveryIds = new Set();
  for (const delivery of value.deliveries) {
    const call = isolated.get(delivery?.callId);
    const retired = call && call.witnessSessionId === delivery.sessionId && delivery.state === 'acknowledged' && ['succeeded','failed','cancelled'].includes(call.status);
    if (!delivery || typeof delivery.id !== 'string' || deliveryIds.has(delivery.id) || (!sessions.has(delivery.sessionId) && delivery.state !== 'cancelled' && !retired)) throw new Error('Invalid delivery identity');
    if (witnesses.has(delivery.sessionId) && call?.witnessSessionId !== delivery.sessionId) throw new Error('Cross-call isolated delivery');
    deliveryIds.add(delivery.id);
    if (!['queued', 'sent', 'acknowledged', 'unconfirmed', 'cancelled'].includes(delivery.state)) throw new Error('Invalid delivery state');
    if (delivery.callId && !callIds.has(delivery.callId)) throw new Error('Orphan call delivery');
  }
  return value;
}
