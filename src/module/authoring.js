import { randomUUID } from 'node:crypto';
import { clone, canonical, sha256 } from '../store/canonical.js';
import { rawHash } from '../store/crypto.js';
import { normalizeModuleSpec } from './spec.js';
import { normalizeSkillSpec, normalizeDocumentSpec, normalizeToolSpec } from './assets.js';
import { normalizeExactRef, normalizePort, normalizeBinding } from './ports.js';
import { preflightModule } from './preflight.js';

const normalizers = Object.freeze({ modules: normalizeModuleSpec, skills: normalizeSkillSpec, documents: normalizeDocumentSpec, tools: normalizeToolSpec });
const own = (value, key) => Object.hasOwn(value, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const assert = (condition, message) => { if (!condition) throw new TypeError(message); };
const nonempty = value => typeof value === 'string' && value.trim();
const safeFile = name => typeof name === 'string' && name && !name.startsWith('/') && !/[\\:\u0000-\u001f\u007f]/.test(name) && name.split('/').every(part => part && part !== '.' && part !== '..');
const pointer = value => value.replaceAll('~', '~0').replaceAll('/', '~1');

function normalizeFiles(input) {
  const files = clone(input);
  assert(object(files), 'Draft files must be a JSON path-to-string map, not source filenames');
  for (const [name, value] of Object.entries(files)) {
    assert(safeFile(name) && !['definition.json', 'manifest.json'].includes(name.split('/')[0]), `Unsafe or reserved draft file ${name}`);
    assert(typeof value === 'string', `Draft file ${name} must contain UTF-8 text`);
    assert(Buffer.byteLength(value) <= 4 * 1024 * 1024, `Draft file ${name} exceeds 4 MiB limit`);
    const parts = name.split('/');
    while (parts.length > 1) { parts.pop(); assert(!own(files, parts.join('/')), `Draft file/directory collision at ${name}`); }
  }
  assert(Object.keys(files).length <= 1000, 'Draft file count exceeds limit');
  assert(Object.values(files).reduce((total, content) => total + Buffer.byteLength(content), 0) <= 8 * 1024 * 1024, 'Draft files total exceeds 8 MiB limit');
  return files;
}
function payload(draft) {
  return { kind: draft.kind, definition: draft.definition, files: draft.files, base: draft.base, provenance: draft.provenance ?? null };
}
/** Bounded, data-only provenance. It never carries task content or authority. */
function normalizeProvenance(value) {
  if (value === undefined || value === null) return null;
  const provenance = clone(value);
  assert(object(provenance), 'Draft provenance must be a data-only object');
  assert(typeof provenance.kind === 'string' && /^[a-z][a-z0-9-]{1,40}$/.test(provenance.kind), 'Draft provenance.kind is invalid');
  assert(canonical(provenance).length <= 4000, 'Draft provenance exceeds 4000 characters');
  return provenance;
}
function diff(oldValue, newValue, path = '') {
  if (canonical(oldValue) === canonical(newValue)) return [];
  if (object(oldValue) && object(newValue)) {
    const result = [];
    for (const key of [...new Set([...Object.keys(oldValue), ...Object.keys(newValue)])].sort()) {
      const target = `${path}/${pointer(key)}`;
      if (!own(oldValue, key)) result.push({ op: 'add', path: target, value: clone(newValue[key]) });
      else if (!own(newValue, key)) result.push({ op: 'remove', path: target, previous: clone(oldValue[key]) });
      else result.push(...diff(oldValue[key], newValue[key], target));
    }
    return result;
  }
  return [{ op: 'replace', path: path || '/', previous: clone(oldValue), value: clone(newValue) }];
}
// Merge immutable JSON data, never mutate the base or traverse inherited keys.
function applyPatch(value, patch) {
  if (!object(patch)) return patch;
  const merged = new Map(Object.entries(object(value) ? value : {}));
  for (const [key, next] of Object.entries(patch)) {
    assert(!['__proto__', 'prototype', 'constructor'].includes(key), `Unsafe patch key: ${key}`);
    if (next === null) merged.delete(key);
    else merged.set(key, applyPatch(merged.get(key), next));
  }
  return Object.fromEntries(merged);
}
function inventory(files) {
  return Object.entries(files).map(([path, content]) => ({ path, bytes: Buffer.byteLength(content), sha256: rawHash(content) }));
}
function semanticRisks(changes) {
  const risks = [];
  for (const { op, path, previous, value } of changes) {
    if (op === 'remove') risks.push({ path, type: 'removed-field' });
    if (/\/(context|text|reviewCriteria)$/.test(path) && previous && !value?.includes(previous)) {
      risks.push({ path, type: 'text-rewritten', before: previous.length, after: value?.length ?? 0 });
    }
    if (/^\/(tools|entry|extends|uses|wiring|limits|interface|inputSchema|outputSchema|timeoutMs)(\/|$)|^\/positions\/[^/]+(\/(role|tools|permissions|skills|documents|inputs|outputs|consumes|produces|reviewCriteria)(\/|$)|$)/.test(path)) {
      risks.push({ path, type: 'authority-or-contract' });
    }
  }
  return risks;
}
function draftTools(definition, files, errors) {
  const tools = definition.tools ?? {};
  for (const [name, tool] of Object.entries(tools)) {
    const path = `tools.${name}`;
    try {
      if (definition.format === 'slot-agents/module' && tool?.source === 'library') {
        normalizeExactRef(tool.ref);
        continue;
      }
      assert(object(tool) && Object.keys(tool).every(key => ['description', 'entry', 'inputSchema', 'outputSchema', 'timeoutMs'].includes(key)), `${path} has unsupported declaration fields`);
      assert(/^[A-Za-z_][A-Za-z0-9_-]{0,35}$/.test(name), `${path} has invalid tool name`);
      assert(nonempty(tool.description), `${path}.description must be nonempty`);
      assert(safeFile(tool.entry), `${path}.entry must be package-relative`);
      assert(own(files, tool.entry), `${path}.entry is missing from draft files`);
      assert(object(tool.inputSchema) && tool.inputSchema.type === 'object' && object(tool.outputSchema), `${path} requires object inputSchema and outputSchema`);
      normalizePort({ type: 'opaque', schema: tool.inputSchema }); normalizePort({ type: 'opaque', schema: tool.outputSchema });
      assert(tool.timeoutMs === undefined || (Number.isSafeInteger(tool.timeoutMs) && tool.timeoutMs >= 1 && tool.timeoutMs <= 3600000), `${path}.timeoutMs is invalid`);
    } catch (error) { errors.push({ path, message: error.message }); }
  }
}

/**
 * Common data-only authoring over host-persisted runtime records. Drafts never
 * enter the published catalog. Edits create new immutable draft identities.
 * The host serializes calls and persists its record; this helper executes no
 * authored files, auto-selects no packages, and infers no source from transcripts.
 *
 * Publication requires BOTH an exact content hash and an injected host approval
 * capability returning exactly true. The default denies even if approvedBy says
 * "user". Do not wire that capability to model-controlled strings or tool args.
 */
export class ModuleAuthoring {
  constructor(record, library, { authorizePublish = () => false, toolRegistry } = {}) {
    this.toolRegistry = toolRegistry;
    assert(object(record) && library && typeof library.put === 'function' && typeof library.resolve === 'function', 'Runtime record and native AssetLibrary required');
    assert(typeof authorizePublish === 'function', 'authorizePublish must be a host function');
    record.assetDrafts ??= []; record.assetPublications ??= [];
    assert(Array.isArray(record.assetDrafts) && Array.isArray(record.assetPublications), 'Invalid authoring record');
    this.record = record; this.library = library; this.authorizePublish = authorizePublish;
    // Repair records written before publish updated the stored draft instead of
    // a detached copy: the publication audit is authoritative evidence.
    const published = new Map(record.assetPublications.map(entry => [entry.draftId, entry]));
    for (const draft of record.assetDrafts) {
      const entry = published.get(draft.id);
      if (draft.status === 'pending' && entry && entry.contentHash === draft.contentHash) {
        draft.status = 'published';
        draft.publishedAt = entry.publishedAt;
      }
    }
  }

  stored(draftId) {
    const draft = this.record.assetDrafts.find(item => item.id === draftId);
    assert(draft, 'Unknown asset draft');
    return draft;
  }

  get(draftId) {
    const draft = this.stored(draftId);
    assert(draft.contentHash === sha256(payload(draft)), 'Draft content hash mismatch; create a new draft instead of mutating');
    return clone(draft);
  }

  draft(kind, definition, files = {}, { base = null, replaces = null, provenance = null } = {}) {
    assert(own(normalizers, kind), `Unknown native asset kind ${kind}`);
    const body = normalizers[kind](definition), resources = normalizeFiles(files);
    const reference = base === null ? null : normalizeExactRef(base);
    if (reference) assert(reference.id === body.id, 'Base package identity must match authored definition');
    if (replaces !== null) {
      const previous = this.get(replaces);
      assert(previous.kind === kind && previous.definition.id === body.id, 'Replacement draft identity mismatch');
    }
    const value = { id: `draft-${randomUUID()}`, kind, definition: body, files: resources, base: reference, replaces,
      provenance: normalizeProvenance(provenance), createdAt: Date.now(), status: 'pending' };
    value.contentHash = sha256(payload(value));
    this.record.assetDrafts.push(clone(value));
    return clone(value);
  }

  async derivePatch(kind, { base, patch, files = {}, replaces = null }) {
    assert(own(normalizers, kind) && object(patch), 'Patch requires a native kind and object patch');
    const ref = normalizeExactRef(base);
    const source = await this.library.resolve(kind, ref);
    const body = applyPatch(source.body, clone(patch));
    for (const key of ['id', 'format', 'version']) assert(body[key] === source.body[key], `Patch cannot change ${key}`);
    // Exact base pins all inherited bytes. Never copy binary resources or scripts into the model transcript.
    return this.draft(kind, body, files, { base: ref, replaces, provenance: { kind: 'merge-patch', inheritAttachments: true } });
  }

  async preview(draftId) { return (await this.#review(draftId)).preview; }

  async #review(draftId) {
    const draft = this.get(draftId), errors = [], unresolvedReferences = [], references = [], checks = [];
    let expectedHead = null, baseFiles = null, definitionDiff = [];
    if (draft.base) {
      baseFiles = { available: false };
      try {
        const base = await this.library.resolve(draft.kind, draft.base, { withAttachments: true });
        definitionDiff = diff(base.body, draft.definition);
        expectedHead = base.scope === 'global' ? null : base.hash;
        assert(base.attachments instanceof Map, 'Verified base attachment inventory unavailable');
        const originals = Object.fromEntries(base.attachments);
        baseFiles = { available: true, files: inventory(originals) };
        if (draft.provenance?.kind === 'merge-patch' && draft.provenance.inheritAttachments === true) {
          draft.files = { ...originals, ...draft.files };
        }
      } catch (error) { errors.push({ path: 'base', message: error.message }); }
    } else definitionDiff = [{ op: 'add', path: '/', value: clone(draft.definition) }];
    try {
      const latest = await this.library.latest(draft.kind, draft.definition.id);
      if (latest.hash !== draft.base?.hash) errors.push({ path: 'base', message: 'Existing asset: pin the exact latest base before publishing an update' });
    } catch (error) {
      if (draft.base || error.code !== 'PACKAGE_NOT_FOUND') errors.push({ path: 'base', message: error.message });
    }
    const addRef = (kind, raw, path) => references.push({ kind, ref: normalizeExactRef(raw), path });
    const auditPorts = (ports, path) => {
      for (const [name, port] of Object.entries(ports ?? {})) if (own(port, 'default')) {
        const binding = normalizeBinding(port, port.default);
        if (binding.kind === 'reference') {
          const kinds = { document: 'documents', skill: 'skills', module: 'modules' };
          if (kinds[port.type]) addRef(kinds[port.type], binding.ref, `${path}.${name}.default`);
          else unresolvedReferences.push({ path: `${path}.${name}.default`, ref: binding.ref, message: 'Reference type has no native catalog resolver; host contract is required' });
        }
      }
    };
    const auditAgent = (agent, path) => {
      for (const [key, kind] of [['skills', 'skills'], ['documents', 'documents']]) for (const [index, ref] of (agent[key] ?? []).entries()) addRef(kind, ref, `${path}.${key}[${index}]`);
      auditPorts(agent.inputs, `${path}.inputs`); auditPorts(agent.outputs, `${path}.outputs`);
    };
    if (draft.kind === 'modules') {
      draftTools(draft.definition, draft.files, errors);
      auditPorts(draft.definition.interface?.inputs, 'interface.inputs'); auditPorts(draft.definition.interface?.outputs, 'interface.outputs');
      for (const [name, position] of Object.entries(draft.definition.positions ?? {})) {
        auditAgent(position, `positions.${name}`);
      }
      for (const [alias, use] of Object.entries(draft.definition.uses ?? {})) addRef('modules', use.module, `uses.${alias}.module`);
      try {
        const entry = await this.library.compile(draft.definition);
        const compiled = entry.compiled;
        // Inherited declarations execute from the derived package, not from the
        // base package. Their resources must therefore be reviewed draft bytes.
        if (draft.definition.extends) draftTools(compiled, draft.files, errors);
        preflightModule(compiled, this.toolRegistry, (module, prefix, execution, composition) => {
          for (const reference of module.compiled.references) {
            const kinds = { document: 'documents', skill: 'skills', module: 'modules', tool: 'tools' };
            const path = `${prefix}${reference.path}`;
            if (kinds[reference.kind]) addRef(kinds[reference.kind], reference.ref, path);
            else unresolvedReferences.push({ path, ref: reference.ref, message: 'Reference type has no native catalog resolver; host contract is required' });
          }
          if (execution) checks.push({ check: 'execution-plan', path: prefix || 'module', valid: true, entry: execution.module.entry });
          if (composition) checks.push({ check: 'composition', path: prefix || 'module', valid: true, order: composition.order });
        });
      } catch (error) { errors.push({ path: 'module', message: error.message }); }
    } else if (draft.kind === 'documents') {
      if (!draft.definition.text.isWellFormed()) errors.push({ path: 'text', message: 'Expected UTF-8 document text' });
      if (Object.keys(draft.files).some(name => name.split('/')[0].toLowerCase() === 'document.md')) {
        errors.push({ path: 'document.md', message: 'Reserved document file; edit the document text instead' });
      }
    } else if (draft.kind === 'skills') draftTools(draft.definition, draft.files, errors);
    else if (draft.kind === 'tools' && !own(draft.files, draft.definition.entry)) {
      errors.push({ path: 'entry', message: 'Tool entry is missing from draft files' });
    }
    for (const reference of references) {
      try { await this.library.resolve(reference.kind, reference.ref); }
      catch (error) { unresolvedReferences.push({ ...reference, message: error.message }); }
    }
    const files = inventory(draft.files), risks = semanticRisks(definitionDiff);
    const byPath = items => Object.fromEntries(items.map(item => [item.path, item.sha256]));
    const fileDiff = diff(byPath(baseFiles?.files ?? []), byPath(files));
    if (draft.base) for (const change of fileDiff) {
      if (change.op === 'remove') errors.push({ path: change.path, message: 'Missing base attachment; supply its bytes or use an incremental patch' });
      else risks.push({ path: change.path, type: 'attachment-changed' });
    }
    const reviewHash = risks.length ? sha256({ contentHash: draft.contentHash, risks }) : null;
    const preview = { draftId: draft.id, kind: draft.kind, definition: draft.definition, contentHash: draft.contentHash, base: draft.base, provenance: draft.provenance ?? null,
      diff: definitionDiff, baseFiles, files, fileDiff, risks, reviewHash, checks, unresolvedReferences, errors, valid: errors.length === 0 && unresolvedReferences.length === 0,
      authoredCodeExecuted: false, approvalRequired: true };
    return { preview, files: draft.files, expectedHead };
  }

  discard(draftId, { reason = '' } = {}) {
    this.get(draftId); // Validate the exact content hash without mutating a returned clone.
    const draft = this.stored(draftId);
    assert(draft.status !== 'published', 'Published drafts cannot be discarded');
    if (draft.status === 'discarded') return clone(draft);
    assert(typeof reason === 'string', 'discard reason must be a string');
    draft.status = 'discarded';
    draft.discardedAt = Date.now();
    draft.discardReason = reason;
    return clone(draft);
  }

  async publish(draftId, { approvedBy, expectedHash, approval, reviewedRisks } = {}) {
    const draft = this.get(draftId);
    assert(draft.status === 'pending', 'Only pending drafts can be published');
    assert(nonempty(approvedBy), 'Explicit host-approved identity is required');
    assert(expectedHash === draft.contentHash, 'Publication expectedHash does not match exact draft content');
    assert(await this.authorizePublish({ draftId, kind: draft.kind, assetId: draft.definition.id, contentHash: draft.contentHash, approvedBy, approval }) === true, 'Host publication approval denied');
    const { preview, files, expectedHead } = await this.#review(draftId);
    assert(preview.valid, `Draft preview has unresolved contracts: ${[...preview.errors, ...preview.unresolvedReferences].map(item => item.message).join('; ')}`);
    assert(!preview.reviewHash || reviewedRisks === preview.reviewHash, 'Explicit human review of semantic risks required');
    // Re-read after asynchronous approval/preview: no approval survives mutation.
    const current = this.stored(draftId);
    assert(current.status === 'pending' && preview.contentHash === expectedHash && this.get(draftId).contentHash === expectedHash, 'Draft changed after approval');
    const entry = await this.library.put(draft.kind, draft.definition, { files, expectedHead });
    this.record.assetPublications.push({ draftId, contentHash: current.contentHash, kind: current.kind, ref: { id: entry.id, revision: entry.revision, hash: entry.hash },
      provenance: current.provenance ?? null, base: draft.base, reviewedRisks: preview.reviewHash, approvedBy, publishedAt: Date.now() });
    current.status = 'published';
    current.publishedAt = Date.now();
    return entry;
  }

  /** Explicitly derive only a known instance definition; no sessions or history. */
  deriveInstance(instance, { id, title } = {}) {
    assert(object(instance) && object(instance.module), 'Known native instance module required');
    assert(nonempty(id), 'Derived reusable module id is required');
    const definition = normalizeModuleSpec(instance.module);
    return normalizeModuleSpec({ ...definition, id, ...(title === undefined ? {} : { title }) });
  }
}
