import { clone, canonical, sha256 } from '../store/canonical.js';
import { AssetLibrary } from '../module/assets.js';
import { MODULE_TOOL_CONTRACTS } from '../module/role-contracts.js';
import { normalizeExactRef, validatePortValue } from '../module/ports.js';
import { ModuleDiscovery } from '../module/discovery.js';
import { dashboardReadModel } from './read-model.js';
import { retryStep } from '../runtime/step-retry.js';
import { readTaskDossier, formatTaskDossierMarkdown } from './dossier-service.js';
import { requestRecoveryCall } from './recovery-service.js';
import { pauseTask, resumeTask, previewCancel, cancelTask } from '../runtime/task-control.js';
import { readAttributedTaskHistory } from './task-history.js';
import { readAssetDependencies } from './asset-dependencies.js';
import { documentRequestLimit, readDocument, saveDocumentDraft } from './document-service.js';
import { readTaskReports } from './task-reports.js';
import { exportTaskReports } from './report-export.js';
import { httpStatus } from '../core/errors.js';
import { HOST_TOOL_EFFECTS, isConfigurableHostToolName } from '../core/tool-registry.js';

const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const DASHBOARD_ACTIONS = new Set(['cancel_call', 'dispose_instance', 'pause_call', 'promote_queued_call', 'recover_root',
  'resolve_request', 'resume_call', 'retry_instantiation', 'inspect_recovery']);
/** One table owns method, field allowlist and registration for every route. */
const ROUTES = Object.freeze({
  roots: { fields: [] },
  state: { fields: ['rootId'] },
  'reconnect-worker': { post: true, fields: ['rootId', 'sessionId'] },
  'retry-preview': { post: true, fields: ['rootId', 'deliveryId'] },
  'retry-confirm': { post: true, fields: ['rootId', 'deliveryId', 'token'] },
  'storage-stats': { storage: 'stats', fields: ['rootId'] },
  'storage-verify': { storage: 'verify', post: true, fields: ['rootId'] },
  'storage-migrate': { storage: 'migrate', post: true, confirm: true, fields: ['rootId', 'confirm', 'expectedHash'] },
  'storage-clean': { storage: 'clean', post: true, confirm: true, fields: ['rootId', 'confirm', 'expectedHash'] },
  setup: { fields: ['rootId'] },
  load: { post: true, fields: ['rootId', 'source'] },
  action: { post: true, fields: ['rootId', 'name', 'args'] },
  'recovery-preview': { post: true, fields: ['rootId', 'decision', 'callId', 'deliveryId', 'reason'] },
  'recovery-confirm': { post: true, fields: ['rootId', 'decision', 'callId', 'deliveryId', 'reason', 'token'] },
  pause: { post: true, fields: ['rootId'] },
  continue: { post: true, fields: ['rootId'] },
  drafts: { fields: ['rootId'] },
  draft: { fields: ['rootId', 'draftId'] },
  document: { fields: ['rootId', 'id', 'revision', 'hash'] },
  'document-draft': { post: true, bodyLimit: documentRequestLimit, fields: ['rootId', 'definition', 'base', 'draftId', 'expectedHash'] },
  publish: { post: true, fields: ['rootId', 'draftId', 'expectedHash', 'reviewedRisks'] },
  'asset-quarantine': { post: true, fields: ['rootId', 'kind', 'id', 'revision', 'hash', 'reason'] },
  discard: { post: true, fields: ['rootId', 'draftId', 'reason'] },
  'member-name': { post: true, fields: ['rootId', 'memberId', 'displayName'] },
  instance: { fields: ['rootId', 'instanceId', 'offset', 'limit'] },
  call: { fields: ['rootId', 'callId', 'offset', 'limit'] },
  assets: { fields: ['rootId', 'kind', 'query'] },
  'tool-catalog': { fields: ['rootId'] },
  asset: { fields: ['rootId', 'kind', 'id', 'revision', 'hash', 'offset', 'limit'] },
  'module-interface': { fields: ['rootId', 'id', 'revision', 'hash'] },
  'position-permissions': { fields: ['rootId', 'id', 'revision', 'hash'] },
  'position-grant': { post: true, fields: ['rootId', 'id', 'revision', 'hash', 'key', 'confirm'] },
  'position-revoke': { post: true, fields: ['rootId', 'key', 'confirm'] },
  'asset-versions': { fields: ['rootId', 'kind', 'id'] },
  'asset-dependencies': { fields: ['rootId', 'kind', 'id', 'revision', 'hash'] },
  'task-preview': { fields: ['rootId', 'taskId'] },
  'task-archive': { post: true, fields: ['rootId', 'taskId', 'expectedHash'] },
  'task-confirm': { post: true, fields: ['rootId', 'taskId', 'expectedHash'] },
  'task-preference': { post: true, fields: ['rootId', 'taskId', 'pinned', 'topicId'] },
  'task-pause': { post: true, fields: ['rootId', 'taskId', 'reason'] },
  'task-resume': { post: true, fields: ['rootId', 'taskId'] },
  'task-cancel-preview': { fields: ['rootId', 'taskId'] },
  'task-cancel': { post: true, fields: ['rootId', 'taskId', 'expectedHash', 'reason'] },
  dossier: { fields: ['rootId', 'taskId', 'callId'] },
  'dossier-export': { fields: ['rootId', 'taskId', 'callId', 'format'] },
  'task-history': { fields: ['rootId', 'taskId', 'offset', 'limit'] },
  'task-reports': { fields: ['rootId', 'taskId', 'offset', 'limit', 'latest'] },
  'task-reports-export': { fields: ['rootId', 'taskId', 'format'] },
  'recovery-call': { post: true, fields: ['rootId', 'sourceCallId', 'targetInstanceId', 'objective', 'inputs'] },
});
async function readBody(req, limit = 65536) {
  const chunks = []; let bytes = 0;
  for await (const chunk of req) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > limit) { const error = new Error('Request body too large'); error.status = 413; throw error; }
    chunks.push(Buffer.from(chunk));
  }
  const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  assert(body && typeof body === 'object' && !Array.isArray(body), 'Body must be an object');
  return body;
}
function liveRoot(ctx, runtime, rootId) {
  const root = runtime.root(rootId);
  assert(root.agent === ctx.agents.get(rootId) && root.coordinator?.row?.agent === root.agent, 'Root Coordinator is not live');
  return root;
}
function page(value, args) {
  const offset = args.offset === undefined ? 0 : Number(args.offset), limit = args.limit === undefined ? 4000 : Number(args.limit);
  assert(Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(limit) && limit > 0 && limit <= 8000, 'Invalid page offset/limit');
  const chars = Array.from(canonical(value));
  const start = Math.min(offset, chars.length), end = Math.min(start + limit, chars.length);
  return { content: chars.slice(start, end).join(''), offset: start, total: chars.length, nextOffset: end < chars.length ? end : null };
}

/** Route actions reuse exactly the root Coordinator's live role authorization. */
export async function moduleDashboardAction(ctx, runtime, body, signal) {
  assert(typeof body.rootId === 'string' && body.rootId, 'rootId required');
  assert(typeof body.name === 'string' && DASHBOARD_ACTIONS.has(body.name), 'Only dashboard-supported Coordinator actions are exposed');
  return runtime.serial(body.rootId, async () => {
    const root = liveRoot(ctx, runtime, body.rootId);
    const exec = { agent: root.agent, name: body.name, signal: signal ?? new AbortController().signal };
    assert(runtime.authorized(root, root.coordinator, body.name, exec) === true, 'Unauthorized or stale Coordinator action');
    const args = validatePortValue({ type: 'object', schema: MODULE_TOOL_CONTRACTS[body.name].parameters }, clone(body.args ?? {}), 'Dashboard action');
    const result = await runtime.executeTool(root, root.coordinator, body.name, args, exec);
    await runtime.save(root);
    return result ?? { ok: true };
  }).then(async result => { await runtime.kick(runtime.root(body.rootId)); return result; });
}

export function moduleDashboardHandler(ctx, runtime, operation, options = {}) {
  return async (req, res, peer) => {
    // DSH 0.3 protects WebServer routes by default and passes the admitted
    // owner Peer as the third handler argument. Older DSH versions passed no
    // Peer and exposed Connection.requestRejection; retain that path for them.
    if (peer !== undefined) {
      if (peer?.principal?.kind !== 'owner') return send(res, 403, { error: 'Owner peer required' });
    } else {
      let connection;
      try { connection = ctx.get('connection'); } catch {}
      if (connection && typeof connection.requestRejection === 'function') {
        const rejection = connection.requestRejection(req);
        if (rejection !== undefined) return send(res, rejection, { error: rejection === 503 ? 'Authentication unavailable' : 'Unauthorized or forbidden' });
      } else if (connection && typeof connection.admit === 'function') {
        return send(res, 403, { error: 'Owner peer required' });
      } else {
        return send(res, 503, { error: 'Authentication unavailable' });
      }
    }
    const route = ROUTES[operation];
    if (!route) return send(res, 404, { error: 'Unknown operation' });
    if (operation.startsWith('position-') && (peer?.principal?.kind !== 'owner' || peer.interactions !== 'answer'))
      return send(res, 403, { error: '需要可交互的工作台所有者身份' });
    const post = route.post === true;
    if (req.method !== (post ? 'POST' : 'GET')) { res.setHeader('allow', post ? 'POST' : 'GET'); return send(res, 405, { error: 'Method not allowed' }); }
    try {
      if (post && String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'application/json') return send(res, 415, { error: 'Expected application/json' });
      const args = post ? await readBody(req, route.bodyLimit) : Object.fromEntries(new URL(req.url, 'http://localhost').searchParams);
      if (post) assert(Object.keys(args).every(key => route.fields.includes(key)), 'Unknown request field');
      if (operation === 'roots') return send(res, 200, { roots: options.listRoots ? await options.listRoots() : [...runtime.roots.values()].map(root => ({ rootId: root.id, title: root.agent.session?.header?.title ?? root.id })) });
      assert(typeof args.rootId === 'string' && args.rootId, 'rootId required');
      if (route.storage) {
        assert(args.rootId.trim() && Object.keys(args).every(key => route.fields.includes(key)), '无效的存储管理参数');
        if (route.confirm) {
          assert(args.confirm === route.storage, '请明确确认本次存储操作');
          assert(typeof args.expectedHash === 'string' && /^[a-f0-9]{64}$/.test(args.expectedHash), '请先刷新存储预览');
        }
      }
      if (operation !== 'load') {
        try { await options.restoreRoot?.(args.rootId); }
        catch (error) {
          if (error.code !== 'ROLE_WRITER_BUSY' || !error.recovery) throw error;
          if (operation === 'setup') return send(res, 200, { loaded: false, eligible: false, native: true, slotAgents: true, recoveryRequired: true });
          if (operation === 'state') return send(res, 200, { rootId: args.rootId, recovery: error.recovery });
          return send(res, 409, { code: error.code, error: error.message });
        }
      }
      if (operation === 'setup' || operation === 'load') {
        const agent = ctx.agents.get(args.rootId);
        // The Web client probes this route while a restored session is still
        // resuming. A missing live Agent is transient, not an invalid root.
        if (!agent) return send(res, 409, { error: 'Root session is still loading', code: 'ROOT_SESSION_PENDING' });
        assert(!runtime.isRoleSession(agent.id), 'Exact live root session required');
        if (operation === 'setup') return send(res, 200, { loaded: runtime.roots.has(args.rootId), eligible: agent.status === 'idle' && !agent.session?.snapshotEvents?.().some(event => ['turn/start', 'user/message', 'assistant/message', 'tool/result'].includes(event.type)), native: true, slotAgents: options.slotAgentsPreset?.(agent) === true });
        assert(typeof options.initialize === 'function', 'Module initialization unavailable');
        return send(res, 200, await options.initialize(agent, args.source));
      }
      if (!runtime.roots.has(args.rootId)) return send(res, 404, { error: 'Native module root is not loaded; legacy sessions require a new session' });
      const root = liveRoot(ctx, runtime, args.rootId);
      if (operation.startsWith('position-')) {
        const verifyOwner = () => assert(!peer.signal?.aborted && !runtime.closed && liveRoot(ctx, runtime, args.rootId) === root, '授权会话已失效');
        const result = await runtime.serial(root.id, async () => {
          verifyOwner();
          const permissions = runtime.positionPermissions;
          const ref = Object.keys(args).some(name => ['id', 'revision', 'hash'].includes(name))
            ? normalizeExactRef({ id: args.id, revision: post ? args.revision : Number(args.revision), hash: args.hash }) : null;
          if (operation === 'position-permissions') return permissions.inspect(root, ref);
          assert(typeof args.key === 'string' && /^[a-f0-9]{64}$/.test(args.key), '请重新检查岗位权限');
          if (operation === 'position-grant') {
            assert(args.confirm === 'grant' && ref, '请确认精确模块版本及岗位');
            await permissions.grant(root, ref, args.key, verifyOwner);
          } else {
            assert(args.confirm === 'revoke', '请确认撤销授权');
            await permissions.revoke(root, args.key);
          }
          runtime.adapter.refreshPosition(args.key);
          return { ok: true };
        });
        return send(res, 200, result);
      }
      if (operation === 'retry-preview' || operation === 'retry-confirm') {
        const result = await runtime.serial(root.id, async () => {
          assert(liveRoot(ctx, runtime, args.rootId) === root && typeof args.deliveryId === 'string' &&
            runtime.authorized(root, root.coordinator, 'recover_root', { agent: root.agent }), '无法核对团队或恢复权限。');
          return retryStep(runtime, root, args, operation === 'retry-confirm');
        });
        return send(res, 200, result);
      }
      if (operation === 'reconnect-worker') {
        return send(res, 200, await runtime.serial(root.id, async () => {
          assert(liveRoot(ctx, runtime, args.rootId) === root && typeof args.sessionId === 'string', '岗位状态已变化');
          return runtime.reconnectWorker(root, args.sessionId);
        }));
      }
      if (route.storage) {
        const result = await runtime.serial(root.id, async () => {
          const check = () => {
            assert(liveRoot(ctx, runtime, args.rootId) === root, '会话已切换，请重新预览');
            if (route.confirm) assert(root.agent.status === 'idle', '请等待协调员空闲后再操作');
          };
          check();
          const inspect = async action => {
            const data = await root.store.store.storageMaintenance(action);
            assert(data?.ok === true, '存储操作失败');
            const stats = { ok: true };
            for (const key of ['bytes', 'files', 'revisions', 'contentBytes', 'unusedBytes', 'unusedFiles', 'generation']) {
              assert(Number.isSafeInteger(data[key]) && data[key] >= 0, '存储统计不完整');
              stats[key] = data[key];
            }
            return { ...stats, fingerprint: sha256({ rootId: root.id, stats }) };
          };
          if (route.confirm) {
            const preview = await inspect('stats');
            assert(args.expectedHash === preview.fingerprint, '存储状态已变化，请刷新预览并重新确认');
            if (route.storage === 'clean') assert(preview.unusedFiles > 0, '没有可清理的无引用内容');
            check();
          }
          return inspect(route.storage);
        });
        return send(res, 200, result);
      }
      if (operation === 'recovery-preview' || operation === 'recovery-confirm') {
        const preview = operation === 'recovery-preview';
        const result = await runtime.serial(root.id, async () => {
          assert(liveRoot(ctx, runtime, args.rootId) === root, 'Stale recovery root');
          const exec = { agent: root.agent, name: 'recover_root' };
          assert(runtime.authorized(root, root.coordinator, exec.name, exec) === true, 'Unauthorized recovery');
          if (preview) return runtime.recoveryAdmin.preview(root, args);
          const result = await runtime.recoveryAdmin.confirm(root, args, args.token);
          await runtime.save(root);
          return result;
        });
        if (!preview) await runtime.kick(root);
        return send(res, 200, result);
      }
      if (operation === 'pause' || operation === 'continue') {
        const result = await runtime.serial(root.id, async () => {
          liveRoot(ctx, runtime, args.rootId);
          return runtime.setUserPaused(root, operation === 'pause');
        });
        if (operation === 'continue') await runtime.kick(root);
        return send(res, 200, { ok: true, result });
      }
      if (operation === 'task-preference') {
        const { taskId, pinned, topicId } = args;
        assert(typeof taskId === 'string' && taskId.trim(), 'taskId required');
        assert(pinned !== undefined || topicId !== undefined, 'Missing task preference');
        assert(pinned === undefined || typeof pinned === 'boolean', 'pinned must be boolean');
        assert(topicId === undefined || (typeof topicId === 'string' && topicId.trim()), 'Invalid topicId');
        const preference = { taskId, ...(pinned !== undefined ? { pinned } : {}), ...(topicId !== undefined ? { topicId } : {}) };
        const result = await runtime.setTaskPreference(root.id, preference, root.agent);
        return send(res, 200, { ok: true, result });
      }
      if (operation === 'task-pause' || operation === 'task-resume') {
        const result = operation === 'task-pause'
          ? await pauseTask(runtime, root.id, { taskId: args.taskId, reason: args.reason }, root.agent)
          : await resumeTask(runtime, root.id, { taskId: args.taskId }, root.agent);
        if (operation === 'task-resume') await runtime.kick(root);
        return send(res, 200, { ok: true, result });
      }
      if (operation === 'task-cancel-preview') {
        assert(Object.keys(args).every(key => ['rootId', 'taskId'].includes(key)), 'Unknown request field');
        assert(typeof args.taskId === 'string' && args.taskId.trim(), 'taskId required');
        return send(res, 200, await previewCancel(runtime, root.id, { taskId: args.taskId }, root.agent));
      }
      if (operation === 'task-cancel') {
        assert(typeof args.taskId === 'string' && args.taskId.trim(), 'taskId required');
        assert(typeof args.expectedHash === 'string' && /^[a-f0-9]{64}$/.test(args.expectedHash), 'Exact cancel preview fingerprint required');
        const result = await cancelTask(runtime, root.id, { taskId: args.taskId, expectedHash: args.expectedHash, reason: args.reason }, root.agent);
        await runtime.kick(root);
        return send(res, 200, { ok: true, result });
      }
      if (operation === 'task-reports-export') {
        assert(Object.keys(args).every(key => ['rootId', 'taskId', 'format'].includes(key)), 'Unknown request field');
        return send(res, 200, await exportTaskReports(ctx.sessionQuery, root, args.taskId, { format: args.format ?? 'markdown' }));
      }
      if (operation === 'task-reports') {
        assert(Object.keys(args).every(key => ['rootId', 'taskId', 'offset', 'limit', 'latest'].includes(key)), 'Unknown request field');
        assert(args.latest === undefined || args.latest === '1' || args.latest === '0', 'latest must be 0 or 1');
        return send(res, 200, await readTaskReports(ctx.sessionQuery, root, args.taskId, { offset: Number(args.offset ?? 0), limit: Number(args.limit ?? 5), latest: args.latest === '1' }));
      }
      if (operation === 'task-history') {
        assert(Object.keys(args).every(key => ['rootId', 'taskId', 'offset', 'limit'].includes(key)), 'Unknown request field');
        return send(res, 200, await readAttributedTaskHistory(ctx.sessionQuery, root, args.taskId, { offset: Number(args.offset ?? 0), limit: Number(args.limit ?? 20) }));
      }
      if (operation === 'recovery-call') {
        const controller = new AbortController();
        const abort = () => controller.abort(); req.once?.('aborted', abort);
        try {
          const result = await runtime.serial(root.id, async () => {
            liveRoot(ctx, runtime, root.id);
            const { rootId: _rootId, ...recoveryArgs } = args;
            try {
              const value = await requestRecoveryCall(runtime, root, recoveryArgs, { agent: root.agent, name: 'call_module', signal: controller.signal });
              await runtime.save(root); return value;
            } catch (error) { await runtime.save(root); throw error; }
          });
          await runtime.kick(root);
          return send(res, 200, { ok: true, result });
        } finally { req.off?.('aborted', abort); }
      }
      if (operation === 'dossier' || operation === 'dossier-export') {
        assert(Object.keys(args).every(key => ['rootId', 'taskId', 'callId', 'format'].includes(key)), 'Unknown request field');
        const dossier = await readTaskDossier(root, { taskId: args.taskId, callId: args.callId });
        if (operation === 'dossier') return send(res, 200, dossier);
        assert(args.format === 'markdown' || args.format === 'json', 'Export format must be markdown or json');
        const name = String(args.taskId ?? args.callId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
        return send(res, 200, { content: args.format === 'markdown' ? formatTaskDossierMarkdown(dossier) : JSON.stringify(dossier, null, 2),
          filename: `${name}.${args.format === 'markdown' ? 'md' : 'json'}`, mediaType: args.format === 'markdown' ? 'text/markdown; charset=utf-8' : 'application/json; charset=utf-8' });
      }
      if (operation === 'task-preview') {
        assert(Object.keys(args).every(key => ['rootId', 'taskId'].includes(key)), 'Unknown request field');
        assert(typeof args.taskId === 'string' && args.taskId.trim(), 'taskId required');
        // Runtime owns its serial/maintenance locking; wrapping it here would
        // deadlock a confirm behind the very root queue it must acquire.
        return send(res, 200, await runtime.taskArchivePreview(root.id, args.taskId));
      }
      if (operation === 'task-archive' || operation === 'task-confirm') {
        assert(typeof args.taskId === 'string' && args.taskId.trim(), 'taskId required');
        assert(typeof args.expectedHash === 'string' && /^[a-f0-9]{64}$/.test(args.expectedHash), 'Exact task preview fingerprint required');
        const result = operation === 'task-confirm'
          ? await runtime.confirmTask(root.id, { taskId: args.taskId, expectedHash: args.expectedHash }, root.agent)
          : await runtime.archiveTask(root.id, { taskId: args.taskId, expectedHash: args.expectedHash }, root.agent);
        return send(res, 200, { ok: true, result });
      }
      if (operation === 'state') {
        return send(res, 200, await dashboardReadModel(ctx, runtime, root));
      }
      if (operation === 'drafts') return send(res, 200, { drafts: (root.record.assetDrafts ?? []).filter(draft => (draft.status ?? 'pending') === 'pending').map(draft => ({ id: draft.id, kind: draft.kind, assetId: draft.definition.id, contentHash: draft.contentHash, createdAt: draft.createdAt, status: draft.status ?? 'pending', provenance: draft.provenance ?? null })) });
      if (operation === 'draft') return send(res, 200, await root.authoring.preview(args.draftId));
      if (operation === 'document') {
        assert(Object.keys(args).every(key => route.fields.includes(key)), 'Unknown request field');
        return send(res, 200, await readDocument(root.library, args));
      }
      if (operation === 'document-draft') {
        const result = await runtime.serial(root.id, () => saveDocumentDraft(runtime, root, args, () => {
          assert(!peer?.signal?.aborted && !runtime.closed && liveRoot(ctx, runtime, args.rootId) === root, '会话已失效');
        }));
        return send(res, 200, result);
      }
      if (operation === 'discard') {
        assert(typeof args.draftId === 'string' && args.draftId.trim(), 'draftId required');
        const result = await runtime.serial(root.id, () => {
          liveRoot(ctx, runtime, args.rootId);
          assert(root.agent.status === 'idle', 'Wait for the Coordinator turn to finish before discarding');
          return root.authoring.discard(args.draftId, { reason: args.reason ?? '' });
        });
        await runtime.save(root);
        return send(res, 200, { ok: true, result });
      }
      if (operation === 'member-name') {
        assert(typeof args.memberId === 'string' && args.memberId.trim(), 'memberId required');
        assert(typeof args.displayName === 'string', 'displayName required');
        const result = await runtime.serial(root.id, () => {
          liveRoot(ctx, runtime, args.rootId);
          return runtime.renameMember(root, args.memberId, args.displayName);
        });
        await runtime.save(root);
        return send(res, 200, { ok: true, result });
      }
      if (operation === 'publish') {
        assert(typeof args.draftId === 'string' && /^[a-f0-9]{64}$/.test(args.expectedHash), 'Exact draft and content hash required');
        // Idle is rechecked inside the serial queue immediately before minting the
        // approval; a turn that starts while this request waits must not overlap.
        const result = await runtime.serial(root.id, () => {
          liveRoot(ctx, runtime, args.rootId);
          assert(root.agent.status === 'idle', 'Wait for the Coordinator turn to finish before publication');
          return runtime.publishApprovedAsset(root, args, root.agent);
        });
        return send(res, 200, { ok: true, result });
      }
      if (operation === 'asset-quarantine') {
        assert(['modules', 'skills', 'documents', 'tools'].includes(args.kind), 'Unknown asset kind');
        assert(typeof args.id === 'string' && args.id, 'asset id required');
        assert(Number.isSafeInteger(args.revision) && args.revision >= 1, 'asset revision required');
        assert(/^[a-f0-9]{64}$/.test(args.hash ?? ''), 'Exact asset hash required');
        const result = await runtime.serial(root.id, () => {
          liveRoot(ctx, runtime, args.rootId);
          assert(root.agent.status === 'idle', 'Wait for the Coordinator turn to finish before deletion');
          return runtime.quarantineAsset(root, args, root.agent);
        });
        return send(res, 200, { ok: true, result });
      }
      if (operation === 'action') {
        const controller = new AbortController();
        const aborted = () => controller.abort();
        req.once?.('aborted', aborted);
        try { return send(res, 200, { ok: true, result: await moduleDashboardAction(ctx, runtime, args, controller.signal) }); }
        finally { req.off?.('aborted', aborted); }
      }
      if (operation === 'instance') {
        const value = root.registry.inspect(args.instanceId);
        return send(res, 200, { instance: value, page: page(value, args) });
      }
      if (operation === 'call') {
        const value = root.registry.callRecord(args.callId);
        return send(res, 200, { call: clone(value), page: page(value, args) });
      }
      if (operation === 'tool-catalog') {
        assert(Object.keys(args).every(key => route.fields.includes(key)), 'Unknown request field');
        const grants = runtime.toolRegistry.list();
        // Discovery is advisory. Never return host objects, executors or tool parameters.
        let discovered;
        try { discovered = runtime.adapter?.discoverHostTools?.(); } catch { /* still show policy */ }
        const candidates = new Map((discovered ?? []).map(tool => [tool.name, tool.description]));
        const entries = grants.map(({ name, description, effects, readOnly, source }) => {
          const found = candidates.has(name);
          candidates.delete(name);
          return { name, description, effects, readOnly, source, registered: true, found };
        });
        for (const [name, description] of candidates) {
          if (isConfigurableHostToolName(name)) entries.push({ name, description, source: 'host', registered: false, found: true });
        }
        return send(res, 200, { entries, effects: HOST_TOOL_EFFECTS, discoveryAvailable: Array.isArray(discovered) });
      }
      if (operation === 'assets') {
        const library = root.library ?? new AssetLibrary({ workspace: options.workspaceOf?.(root.agent) ?? root.agent.session.header.cwd });
        const discovery = root.discovery ?? new ModuleDiscovery(library);
        const listing = await discovery.query({ kind: args.kind ?? 'modules', query: args.query ?? '' });
        return send(res, 200, { ...listing, entries: listing.cards });
      }
      if (operation === 'asset-dependencies') {
        assert(Object.keys(args).every(key => ['rootId', 'kind', 'id', 'revision', 'hash'].includes(key)), 'Unknown request field');
        const ref = normalizeExactRef({ id: args.id, revision: Number(args.revision), hash: args.hash });
        return send(res, 200, await readAssetDependencies(root.library, { kind: args.kind ?? 'modules', ref }));
      }
      if (operation === 'asset-versions') {
        assert(Object.keys(args).every(key => ['rootId', 'kind', 'id'].includes(key)), 'Unknown request field');
        assert(['modules', 'skills', 'documents', 'tools'].includes(args.kind), 'Unknown asset kind');
        assert(typeof args.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(args.id), 'Exact asset id required');
        const listing = await root.library.list(args.kind);
        const versions = listing.entries.filter(entry => entry.id === args.id).map(entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash,
          title: entry.body.title ?? entry.id, description: entry.body.description ?? '' })).sort((a, b) => b.revision - a.revision);
        return send(res, 200, { kind: args.kind, id: args.id, versions, coverage: listing.coverage, errors: listing.errors, readOnly: true });
      }
      if (operation === 'module-interface') {
        assert(Object.keys(args).every(key => ['rootId', 'id', 'revision', 'hash'].includes(key)), 'Unknown request field');
        const ref = normalizeExactRef({ id: args.id, revision: Number(args.revision), hash: args.hash });
        const entry = await root.library.compile(ref);
        const { compiled: _metadata, ...definition } = entry.compiled;
        return send(res, 200, { ref, definition, readOnly: true, executed: false });
      }
      if (operation === 'asset') {
        const ref = normalizeExactRef({ id: args.id, revision: Number(args.revision), hash: args.hash });
        const entry = await root.library.resolve(args.kind ?? 'modules', ref);
        return send(res, 200, { ref, scope: entry.scope, kind: args.kind ?? 'modules', page: page(entry.body, args) });
      }
      return send(res, 404, { error: 'Unknown operation' });
    } catch (error) { return send(res, httpStatus(error), { error: error.message, ...(error.code ? { code: error.code } : {}) }); }
  };
}

export function installModuleDashboard(ctx, runtime, options = {}) {
  ctx.inject(['webServer', 'connection'], scope => {
    for (const operation of Object.keys(ROUTES)) scope.effect(() => scope.webServer.register({
      kind: 'exact', path: `/plugins/slot-agents/${operation}`, handler: moduleDashboardHandler(scope, runtime, operation, options),
    }));
  });
}
