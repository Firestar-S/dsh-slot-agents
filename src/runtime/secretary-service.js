import { randomUUID } from 'node:crypto';
import { ROLE } from '../core/roles.js';
import { MODULE_TOOL_CONTRACTS, SECRETARY_PROMPT } from '../module/role-contracts.js';
import { validatePortValue } from '../module/ports.js';

const uid = prefix => `${prefix}-${randomUUID()}`;
const positiveNumber = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const SECRETARY_TOTAL_LINE = positiveNumber('SLOT_AGENTS_SECRETARY_TOTAL_LINE', 500_000);
const SECRETARY_CONTEXT_RATIO = Math.min(1, positiveNumber('SLOT_AGENTS_SECRETARY_CONTEXT_RATIO', 0.5));
const SECRETARY_REPORT_BYTES = 4096;
const SECRETARY_BRIEF_BYTES = 2048;
export const SECRETARY_TOOLS = new Set(['read', 'glob', 'grep', 'now', 'submit_secretary_report']);

/** Two budgets only: cumulative prompt tokens and current context occupancy. */
export function secretaryBudget(usage, context, { totalLine = SECRETARY_TOTAL_LINE, contextRatio = SECRETARY_CONTEXT_RATIO } = {}) {
  const promptTokens = usage
    ? (usage.uncachedInputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    : null;
  const contextTokens = Number.isFinite(context?.usedTokens) ? context.usedTokens : null;
  const contextWindow = Number.isFinite(context?.contextWindow) ? context.contextWindow : null;
  const contextHit = contextTokens !== null && contextWindow !== null && contextWindow > 0 && contextTokens >= contextRatio * contextWindow;
  const totalHit = promptTokens !== null && promptTokens >= totalLine;
  return { promptTokens, contextTokens, contextWindow, contextHit, totalHit, hit: contextHit || totalHit };
}

/** Short-lived read-only Secretary service. No task, review or scheduling authority. */
export class SecretaryService {
  constructor(runtime) { this.runtime = runtime; }

  options(root, member) {
    const runtime = this.runtime, report = MODULE_TOOL_CONTRACTS.submit_secretary_report;
    return {
      id: member.id, role: ROLE.Agent, rootAgent: root.agent, templateId: '__secretary', presetId: 'slot-agents-worker',
      prompt: SECRETARY_PROMPT, nativeTools: ['read', 'glob', 'grep'],
      tools: [{ name: 'now',
        description: 'Return the current local date/time, IANA time zone and weekday. Deterministic; no file read needed.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: { schema: {}, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
        execute: (args, exec) => runtime.serial(root.id, async () => {
          if (!runtime.authorized(root, member, 'now', exec)) throw new Error('Unauthorized or stale Secretary interaction');
          return this.now();
        }) }, { name: 'submit_secretary_report', ...report,
        output: { schema: {}, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
        execute: (args, exec) => runtime.serial(root.id, async () => {
          if (!runtime.authorized(root, member, 'submit_secretary_report', exec)) throw new Error('Unauthorized or stale Secretary interaction');
          validatePortValue({ type: 'object', schema: report.parameters }, args, 'submit_secretary_report arguments');
          return this.report(root, member, args);
        }) }],
      assignment: () => member.assignment ? { ...member.assignment, approved: true, status: 'executing' } : null,
      canExecute: (name, exec) => runtime.authorized(root, member, name, exec),
    };
  }

  now(now = new Date()) {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const weekday = new Intl.DateTimeFormat('zh-CN', { timeZone, weekday: 'long' }).format(now);
    const local = new Intl.DateTimeFormat('zh-CN', { timeZone, dateStyle: 'full', timeStyle: 'long' }).format(now);
    const isoDate = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    return { now: now.toISOString(), isoDate, timeZone, weekday, local };
  }

  async ask(root, member, args) {
    const runtime = this.runtime;
    if (member.role !== ROLE.Coordinator) throw new Error('Only the Coordinator may ask the Secretary');
    const objective = typeof args.objective === 'string' ? args.objective.trim() : '';
    if (!objective) throw new Error('Secretary objective required');
    const brief = JSON.stringify({ objective, inputs: args.inputs ?? {}, constraints: args.constraints ?? [], acceptance: args.acceptance ?? [], hints: args.hints ?? [] });
    if (brief.length > SECRETARY_BRIEF_BYTES) throw new Error(`Secretary brief exceeds ${SECRETARY_BRIEF_BYTES} bytes; shorten it`);
    if ((root.record.queries ?? []).some(query => query.kind === 'secretary' && query.status === 'running')) throw new Error('A Secretary query is already running in this root');
    const query = { id: uid('query'), kind: 'secretary', ownerId: root.id, taskIds: root.context?.current() ?? [], objective, brief,
      status: 'running', result: null, createdAt: Date.now(), instanceId: null, callId: null, budget: null };
    root.context?.dispatched(query.taskIds);
    root.record.queries ??= []; root.record.queries.push(query);
    const secretary = { id: uid('session'), rootId: root.id, role: ROLE.Agent, ownerId: root.id, supervisorId: root.id,
      instanceId: null, position: '__secretary', service: 'secretary', busy: false, submitted: false,
      assignment: { purpose: 'secretary', queryId: query.id, objective, approved: true, status: 'executing' }, budgetFinalizing: false };
    try {
      secretary.row = await runtime.adapter.createRole(this.options(root, secretary));
    } catch (error) {
      query.status = 'failed';
      query.result = { status: 'failed', reason: 'spawn_failed', summary: 'Secretary session could not be created', evidence: [], partial: null, suggestedNext: null, budget: null };
      runtime.send(root, root.coordinator.row, root.id, { purpose: 'secretary-failed', queryId: query.id, result: query.result });
      throw error;
    }
    root.record.sessions.push({ id: secretary.id, role: ROLE.Agent, ownerId: root.id, supervisorId: root.id, instanceId: null, position: '__secretary', service: 'secretary' });
    runtime.registerMember(secretary);
    const inputs = { ...(args.inputs ?? {}) };
    if (args.hints?.length) inputs.hints = args.hints;
    runtime.enqueue(root, secretary, secretary.assignment,
      { objective, inputs, constraints: args.constraints ?? [], acceptance: args.acceptance ?? [] },
      'call', { id: root.id, role: ROLE.Coordinator });
    return { queryId: query.id, status: 'running' };
  }

  report(root, member, args) {
    const runtime = this.runtime;
    const query = (root.record.queries ?? []).find(item => item.id === member.assignment?.queryId);
    if (!query) throw new Error('No running Secretary query');
    if (member.submitted) throw new Error('Secretary report already submitted');
    const text = JSON.stringify(args);
    if (text.length > SECRETARY_REPORT_BYTES) throw new Error(`Secretary report exceeds ${SECRETARY_REPORT_BYTES} bytes; shorten it`);
    const result = { status: args.status, reason: args.reason ?? null, summary: args.summary,
      evidence: args.evidence ?? [], partial: args.partial ?? null, suggestedNext: args.suggestedNext ?? null, budget: query.budget ?? null };
    query.result = result; query.status = 'completed'; member.submitted = true;
    runtime.send(root, root.coordinator.row, member.id, { purpose: 'secretary-result', queryId: query.id, result });
    return result;
  }

  async preStep(member, payload, decision) {
    if (member.budgetFinalizing) return decision;
    const runtime = this.runtime, root = runtime.root(member.rootId);
    const [usage, context] = await Promise.all([
      runtime.adapter.tokenUsage?.(member.id),
      runtime.adapter.contextUsage?.(member.id),
    ]);
    const budget = secretaryBudget(usage, context);
    if (!budget.hit) return decision;
    member.budgetFinalizing = true;
    const query = (root.record.queries ?? []).find(item => item.id === member.assignment?.queryId);
    if (query) query.budget = { ...budget, turn: payload.turn, step: payload.step, at: Date.now() };
    try { await runtime.adapter.setSubmissionOnly?.(member.row, true); }
    catch (error) { console.error('[slot-agents module] Secretary tool restriction failed', error); }
    const text = `Budget reached (context ${budget.contextTokens ?? '?'} / ${budget.contextWindow ?? '?'}; cumulative prompt ${budget.promptTokens ?? '?'}). Do not call read/glob/grep. Submit a short report now with status "insufficient", reason "budget", summary, partial findings and suggestedNext. No more tool calls.`;
    return { ...decision, messages: [...(decision.messages ?? []), { id: uid('secretary-budget'), role: 'user',
      content: [{ type: 'text', text }], source: { kind: 'secretary-budget', form: 'snapshot' } }] };
  }

  async finish(root, member) {
    const runtime = this.runtime;
    const query = (root.record.queries ?? []).find(item => item.id === member.assignment?.queryId);
    if (query && query.status !== 'completed') {
      query.status = 'failed';
      query.result = { status: 'insufficient', reason: member.budgetFinalizing ? 'budget' : 'ended_without_report',
        summary: 'Secretary ended without a typed report', evidence: [], partial: null, suggestedNext: null, budget: query.budget ?? null };
      runtime.send(root, root.coordinator.row, member.id, { purpose: 'secretary-failed', queryId: query.id, result: query.result });
    }
    await runtime.revokeMember(root, member);
    member.assignment = null; member.submitted = false;
    await runtime.save(root);
  }
}
