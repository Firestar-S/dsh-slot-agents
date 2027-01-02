import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { conflict, unauthorized } from '../core/errors.js';
import { normalizeExactRef } from '../module/ports.js';
import { normalizeModuleSpec } from '../module/spec.js';
import { sha256 } from '../store/canonical.js';
import { executionDirectory } from './workspace-scope.js';

const modes = ['read-only', 'workspace-write', 'danger-full-access'];
const digest = z.string().regex(/^[a-f0-9]{64}$/);
// Neither a ModuleSpec nor the workspace task journal is an authority store.
export const positionGrantDomain = {
  name: 'slot_agents_position_grants', version: 1, layout: 'per-record',
  tables: { grants: { valueSchema: z.object({
    workspace: z.string(), moduleRef: z.object({ id: z.string(), revision: z.number().int().positive(), hash: digest }),
    definitionHash: digest, position: z.string(), preset: z.enum(modes), tools: z.array(z.string()),
  }).strict() } },
};

function workspaceOf(path) {
  if (!path || !isAbsolute(path)) throw new Error('无法确认岗位授权工作区');
  return realpathSync.native(path);
}

function requests(root, definition, ref) {
  const seats = Object.entries(definition.positions).filter(([, spec]) => spec.role === 'Agent' &&
    spec.permissions && spec.permissions.preset !== 'inherit');
  if (!seats.length) return [];
  const workspace = workspaceOf(executionDirectory(root));
  const moduleRef = ref ? normalizeExactRef(ref) : null;
  const definitionHash = sha256(definition);
  return seats.map(([position, spec]) => ({ workspace, moduleRef, definitionHash, position,
    preset: spec.permissions.preset, tools: spec.tools.allow.filter(name => !spec.tools.deny.includes(name)) }));
}

/** All permission decisions are synchronous once the exact module has compiled.
 * The host guard consults the durable domain again for every business operation. */
export class PositionPermissions {
  constructor(ctx, table) { this.ctx = ctx; this.table = table; }

  policy(session, workspace) {
    const service = this.ctx.get?.('sandboxPolicy') ?? this.ctx.sandboxPolicy;
    const policy = service?.resolve({ session });
    if (!modes.includes(policy?.mode) || workspaceOf(policy.workspaceRoot) !== workspace)
      throw unauthorized('岗位沙箱或工作区已变化，拒绝使用原授权');
    return policy.mode;
  }

  rootMode(root, workspace) {
    const service = this.ctx.permissionPresets;
    const name = service.current(root.agent.session);
    if (!name || name === 'auto' || name === 'custom') throw unauthorized('请先为根会话选择明确的权限预设');
    const mode = this.policy(root.agent.session, workspace);
    if (service.resolve(name)?.sandbox !== mode) throw unauthorized('根会话权限与沙箱不一致');
    return mode;
  }

  check(root, request, key) {
    const mode = this.rootMode(root, request.workspace);
    const { preset, moduleRef } = request;
    if (!modes.includes(preset)) throw unauthorized('未知岗位权限');
    // read-only can always be narrowed via the Host's sandbox/mode event.
    // Never synthesize a writable preset that this deployment does not offer.
    if (preset !== 'read-only') {
      let configured;
      try { configured = this.ctx.permissionPresets.resolve(preset); }
      catch { /* A removed preset also invalidates previously admitted seats. */ }
      if (configured?.sandbox !== preset) throw unauthorized(`宿主未提供匹配的权限预设：${preset}`);
    }
    const needsGrant = modes.indexOf(preset) > modes.indexOf(mode);
    if (needsGrant && !moduleRef) throw unauthorized('临时模块不能提权。请先发布模块，再由用户确认岗位权限。');
    const saved = moduleRef && this.table?.get(key);
    const granted = Boolean(saved && sha256(saved) === key);
    return { needsGrant, granted };
  }

  require(root, request, key) {
    const { needsGrant, granted } = this.check(root, request, key);
    if (needsGrant && !granted) {
      const ref = request.moduleRef;
      throw unauthorized(`${ref.id}@${ref.revision} 岗位 ${request.position} 需要 ${request.preset}。请用户到工作台 → 资产 → 该模块版本 → 岗位权限批准后重试。`);
    }
  }

  preflight(root, definition, ref) {
    for (const request of requests(root, definition, ref)) this.require(root, request, sha256(request));
  }

  checkTree(root, compiled, ref) {
    const { compiled: metadata, ...definition } = compiled;
    this.preflight(root, normalizeModuleSpec(definition), ref);
    for (const [alias, child] of Object.entries(metadata.modules)) this.checkTree(root, child, definition.uses[alias].module);
  }

  bind(root, instance, position) {
    const request = requests(root, instance.module, instance.moduleRef).find(item => item.position === position);
    if (!request || instance.definitionHash !== request.definitionHash) throw unauthorized('岗位不属于当前模块定义');
    const key = sha256(request);
    return { key, preset: request.preset, require: () => this.require(root, request, key),
      mode: session => this.policy(session, request.workspace) };
  }

  async publishedRequests(root, ref) {
    const { compiled: { compiled: _metadata, ...definition } } = await root.library.compile(ref);
    return requests(root, normalizeModuleSpec(definition), ref);
  }

  async inspect(root, ref) {
    const workspace = workspaceOf(executionDirectory(root));
    const grants = [...this.table.entries()].filter(([, row]) => row.workspace === workspace).map(([key, row]) => ({ key, ...row }));
    if (!ref) return { workspace, grants };
    const rows = await this.publishedRequests(root, ref);
    const positions = rows.map(row => {
      const key = sha256(row);
      try { return { ...row, key, ...this.check(root, row, key) }; }
      catch (error) { return { ...row, key, granted: grants.some(g => g.key === key), needsGrant: false, error: error.message }; }
    });
    return { workspace, grants, positions, rootMode: this.policy(root.agent.session, workspace) };
  }

  // Called only from the owner dashboard. Never accept a definition, path,
  // permission level or tool list supplied by a client as a grant.
  async grant(root, ref, key, verifyOwner) {
    const request = (await this.publishedRequests(root, ref)).find(row => sha256(row) === key);
    if (!request || !this.check(root, request, key).needsGrant) throw conflict('岗位权限申请已变化，请刷新后重新确认');
    verifyOwner();
    await this.table.put(key, request);
  }

  async revoke(root, key) {
    if (this.table.get(key)?.workspace !== workspaceOf(executionDirectory(root))) throw conflict('授权不存在或不属于当前工作区');
    await this.table.delete(key);
  }
}
