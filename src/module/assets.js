import { PackageStore } from '../store/package-store.js';
import { clone, sha256 } from '../store/canonical.js';
import { normalizeModuleSpec } from './spec.js';
import { normalizeExactRef } from './ports.js';
import { compileModule } from './compiler.js';
import { normalizeToolSpec } from './tools.js';
export { normalizeToolSpec };

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fields = (value, allowed, label) => {
  if (!object(value)) throw new TypeError(`${label} must be an object`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new TypeError(`${label}: unknown field ${key}`);
};
const text = (value, label, fallback) => {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} must be nonempty`);
  return value;
};
const safePath = value => typeof value === 'string' && value.length && !value.includes('\\') && !value.startsWith('/') && value.split('/').every(part => part && part !== '.' && part !== '..');

/** Skill is context plus implementations, never a native-tool grant disguised as content. */
export function normalizeSkillSpec(input) {
  const value = clone(input);
  fields(value, ['format', 'version', 'id', 'title', 'description', 'tags', 'context', 'tools'], 'SkillSpec');
  if (value.format !== 'slot-agents/skill' || value.version !== 1) throw new Error('unsupported native skill format');
  const result = { format: value.format, version: 1, id: text(value.id, 'skill.id'), title: text(value.title, 'skill.title', value.id),
    description: value.description ?? '', tags: value.tags ?? [], context: value.context ?? '', tools: {} };
  if (typeof result.description !== 'string' || typeof result.context !== 'string' || !Array.isArray(result.tags) || result.tags.some(tag => typeof tag !== 'string' || !tag)) throw new TypeError('Invalid skill metadata/context');
  if (!object(value.tools ?? {})) throw new TypeError('skill.tools must be an object');
  for (const [name, raw] of Object.entries(value.tools ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) throw new TypeError('Invalid skill tool name');
    fields(raw, ['description', 'entry', 'inputSchema', 'outputSchema', 'timeoutMs'], `tools.${name}`);
    if (!safePath(raw.entry)) throw new TypeError('Tool entry must be package-relative');
    if (!object(raw.inputSchema) || !object(raw.outputSchema)) throw new TypeError('Tool requires inputSchema and outputSchema');
    const timeoutMs = raw.timeoutMs ?? 120000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3600000) throw new TypeError('Invalid tool timeout');
    result.tools[name] = { description: text(raw.description, 'tool.description'), entry: raw.entry,
      inputSchema: raw.inputSchema, outputSchema: raw.outputSchema, timeoutMs };
  }
  return result;
}
export function normalizeDocumentSpec(input) {
  const value = clone(input);
  fields(value, ['format', 'version', 'id', 'title', 'description', 'tags', 'text'], 'DocumentSpec');
  if (value.format !== 'slot-agents/document' || value.version !== 1 || typeof value.text !== 'string') throw new Error('unsupported document format');
  if (!Array.isArray(value.tags ?? []) || (value.tags ?? []).some(tag => typeof tag !== 'string')) throw new TypeError('document tags must be strings');
  return { format: value.format, version: 1, id: text(value.id, 'document.id'), title: text(value.title, 'document.title', value.id),
    description: value.description ?? '', tags: value.tags ?? [], text: value.text };
}
const NORMALIZERS = Object.freeze({ modules: normalizeModuleSpec, skills: normalizeSkillSpec, documents: normalizeDocumentSpec, tools: normalizeToolSpec });

/** One authority for native reusable assets; legacy formats require explicit conversion. */
export class AssetLibrary {
  constructor(options) { this.store = options.store ?? new PackageStore(options); }
  async put(kind, body, options) {
    const normalize = NORMALIZERS[kind];
    if (!normalize) throw new Error(`Unknown asset kind ${kind}`);
    return this.store.put(kind, normalize(body), options);
  }
  async get(kind, id, revision, options) {
    return this.#read(kind, () => this.store.get(kind, id, revision, options));
  }
  async latest(kind, id) {
    return this.#read(kind, () => this.store.latest(kind, id));
  }
  async #read(kind, read) {
    const normalize = NORMALIZERS[kind];
    if (!normalize) throw new Error(`Unknown asset kind ${kind}`);
    const entry = await read();
    return { ...entry, body: normalize(entry.body) };
  }
  async resolve(kind, reference, options) {
    const ref = normalizeExactRef(reference);
    const entry = await this.get(kind, ref.id, ref.revision, options);
    if (entry.hash !== ref.hash) throw new Error(`${kind} package digest mismatch`);
    return entry;
  }
  async quarantine(kind, reference, options = {}) {
    const ref = normalizeExactRef(reference);
    return this.store.quarantine(kind, ref.id, ref.revision, ref.hash, options);
  }
  async list(kind) {
    if (!NORMALIZERS[kind]) throw new Error(`Unknown asset kind ${kind}`);
    const listing = await this.store.list(kind);
    const entries = [], errors = [...listing.errors];
    for (const entry of listing.entries) {
      try { entries.push({ ...entry, body: NORMALIZERS[kind](entry.body) }); }
      catch (error) { errors.push({ id: entry.id, revision: entry.revision, message: error.message }); }
    }
    return { entries, errors, coverage: { ...listing.coverage, complete: errors.length === 0, valid: entries.length, invalid: errors.length } };
  }
  async compile(referenceOrDefinition) {
    const entry = referenceOrDefinition?.format === 'slot-agents/module'
      ? { body: normalizeModuleSpec(referenceOrDefinition), hash: null, packageRoot: null }
      : await this.resolve('modules', referenceOrDefinition);
    const compiled = await compileModule(entry.body, {
      resolveModule: ref => this.resolve('modules', ref),
      resolveTool: ref => this.resolve('tools', ref),
    });
    return { ...entry, compiled, definitionHash: sha256(entry.body) };
  }
  async search(kind, { query = '', tags = [], latest = true } = {}) {
    const listing = await this.list(kind);
    let entries = listing.entries;
    if (latest) {
      // The listing contains only valid revisions. Resolve identities before
      // matching metadata so corrupt publications never expose stale cards.
      const ids = new Set(entries.map(entry => entry.id));
      entries = [];
      for (const id of ids) {
        try { entries.push(await this.latest(kind, id)); }
        catch (error) {
          // Keep precise inventory diagnostics, including the revision if known.
          if (!listing.errors.some(item => item.id === id && item.message === error.message)) {
            listing.errors.push({ id, message: error.message });
          }
        }
      }
      listing.coverage.invalid = listing.errors.length;
      listing.coverage.complete = listing.errors.length === 0;
    }
    const needle = query.trim().toLowerCase(), wantedTags = tags.map(tag => tag.toLowerCase());
    return { ...listing, entries: entries.filter(entry => {
      const hay = [entry.id, entry.body.title, entry.body.description, ...(entry.body.tags ?? [])].join('\n').toLowerCase();
      return (!needle && !wantedTags.length) || (needle && hay.includes(needle)) || wantedTags.some(tag => (entry.body.tags ?? []).some(value => value.toLowerCase() === tag));
    }) };
  }
}

/**
 * Catalog card. `entry.body` may still carry `extends`, in which case the body is
 * an authored delta rather than a complete definition: report it as unresolved
 * instead of pretending the partial fields are the whole module.
 */
export function moduleCard(entry) {
  const spec = normalizeModuleSpec(entry.body);
  const base = { id: entry.id, revision: entry.revision, hash: entry.hash, title: spec.title, description: spec.description, tags: spec.tags };
  if (spec.extends) return { ...base, resolutionRequired: true, extends: spec.extends,
    note: 'This revision extends another module. Resolve or compile it before instantiating.' };
  const positions = spec.positions ?? {}, entryName = spec.entry ?? null, entrySpec = entryName ? positions[entryName] : undefined;
  return { ...base, inputs: spec.interface?.inputs ?? {}, outputs: spec.interface?.outputs ?? {},
    positions: Object.fromEntries(Object.entries(positions).map(([key, value]) => [key, { role: value.role ?? null, consumes: value.consumes ?? [], produces: value.produces ?? [] }])),
    uses: Object.keys(spec.uses ?? {}), tools: Object.keys(spec.tools ?? {}), entry: entryName,
    rootOnly: entrySpec?.role === 'Coordinator',
    ...(entrySpec?.role === 'Coordinator' ? { note: 'Root composition: start a new Slot Agents root session instead of instantiating it as a child team.' } : {}) };
}
