#!/usr/bin/env node
import { readFile, readdir, lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AssetLibrary, normalizeSkillSpec, normalizeDocumentSpec } from '../src/module/assets.js';
import { normalizeModuleSpec } from '../src/module/spec.js';
import { normalizePort, normalizeExactRef } from '../src/module/ports.js';
import { compileModule } from '../src/module/compiler.js';
import { sha256 } from '../src/store/canonical.js';

const own = (value, key) => Object.hasOwn(value, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const kindMap = { workflow: 'modules', employee: 'modules', skill: 'skills', document: 'documents' };
const inputKind = { skill: 'skill', document: 'document', workflow: 'workflow', module: 'workflow', agent: 'employee', template: 'employee' };
const recordKey = (kind, id, revision) => JSON.stringify([kind, id, revision]);
const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
const text = value => typeof value === 'string' ? value : Array.isArray(value) && value.every(item => typeof item === 'string') ? value.join('\n') : '';

async function entries(path) {
  try { return await readdir(path, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
async function canonicalPath(path) {
  const absolute = resolve(path);
  try { return await realpath(absolute); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = dirname(absolute);
    assert(parent !== absolute, `Cannot resolve path ${absolute}`);
    return join(await canonicalPath(parent), absolute.slice(parent.length + 1));
  }
}
const contains = (parent, child) => { const path = relative(parent, child); return path === '' || (!path.startsWith('..') && !isAbsolute(path)); };

/**
 * Explicit one-shot converter, not an execution adapter. Latest revisions become
 * roots; pinned older dependencies are additionally converted on demand. Source
 * task-record/staging files are never scanned, changed, moved or deleted.
 * Dry-run performs all normalization/dependency checks but never creates output.
 * It labels provisional hashes as plan-only; only apply yields package pins.
 */
export async function migrateModules({ sourceLibrary, destinationLibrary, apply = false } = {}) {
  assert(typeof sourceLibrary === 'string' && sourceLibrary && typeof destinationLibrary === 'string' && destinationLibrary, 'sourceLibrary and destinationLibrary are required explicit paths');
  const source = await canonicalPath(sourceLibrary), destination = await canonicalPath(destinationLibrary);
  assert(!contains(source, destination) && !contains(destination, source), 'Source and destination libraries must be distinct and non-overlapping (including symlinks)');
  assert((await lstat(source)).isDirectory(), 'Source library must exist');
  const report = { apply: Boolean(apply), sourceLibrary: source, destinationLibrary: destination, sourceUnchanged: true, planned: [], published: [], unresolved: [], warnings: [], ignored: ['employee/staging', 'task-record'], complete: false };
  const records = new Map(), latest = new Map(), invalidLatest = new Map();
  for (const kind of Object.keys(kindMap)) {
    const root = join(source, kind, ...(kind === 'employee' ? ['templates'] : []));
    for (const directory of (await entries(root)).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!directory.isDirectory()) { if (directory.isSymbolicLink()) report.unresolved.push({ kind, path: join(root, directory.name), message: 'Symlink source directories are forbidden' }); continue; }
      for (const file of await entries(join(root, directory.name))) {
        if (!/^[1-9][0-9]*\.json$/.test(file.name)) continue;
        const path = join(root, directory.name, file.name), revision = Number(file.name.slice(0, -5));
        const fallbackId = directory.name.startsWith('~b64~') ? Buffer.from(directory.name.slice(5), 'base64url').toString('utf8') : directory.name;
        const latestKey = JSON.stringify([kind, fallbackId]);
        try {
          assert(file.isFile(), 'Legacy definition must be a regular file, not a symlink');
          const record = JSON.parse(await readFile(path, 'utf8'));
          assert(object(record) && object(record.body) && record.id === record.body.id && record.id === fallbackId && record.revision === revision && Number.isSafeInteger(revision), 'Legacy record identity mismatch');
          assert(record.format === `slot-agents/${kind === 'employee' ? 'employee-template' : kind}` && record.version === 1, 'Unsupported legacy envelope');
          assert(record.hash === sha256(record.body), 'Legacy body hash mismatch');
          const key = recordKey(kind, record.id, revision);
          assert(!records.has(key), 'Duplicate legacy identity');
          records.set(key, { ...record, kind, path });
          if (!latest.has(latestKey) || latest.get(latestKey).revision < revision) latest.set(latestKey, { ...record, kind, path });
        } catch (error) {
          report.unresolved.push({ kind, id: fallbackId, revision, path, message: error.message });
          invalidLatest.set(latestKey, Math.max(invalidLatest.get(latestKey) ?? 0, revision));
        }
      }
    }
  }
  const library = new AssetLibrary({ workspace: dirname(destination), root: destination });
  const converted = new Map(), active = new Set(), virtual = new Map();
  const warning = (record, message) => report.warnings.push({ kind: record.kind, id: record.id, revision: record.revision, message });
  async function publish(kind, body, files = {}) {
    if (apply) return library.put(kind, body, { files });
    const entry = { id: body.id, revision: 1, hash: sha256({ planOnly: true, kind, body, files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, Buffer.from(bytes).toString('base64')])) }), body };
    virtual.set(`${kind}:${entry.hash}`, entry);
    return entry;
  }
  async function remap(kind, raw) {
    const ref = normalizeExactRef({ id: raw?.id, revision: raw?.revision, hash: raw?.hash });
    const record = records.get(recordKey(kind, ref.id, ref.revision));
    assert(record && record.hash === ref.hash, `Unresolved exact legacy ${kind} dependency ${ref.id}@${ref.revision} (missing or hash mismatch)`);
    return exact(await convert(record));
  }
  async function attached(record, values, kind) {
    const refs = [];
    for (const value of values ?? []) {
      assert(object(value), `Legacy ${kind} attachment is not an exact reference`);
      refs.push(await remap(kind, value));
    }
    return refs;
  }
  async function convertSkill(record) {
    const body = record.body, slot = body.slot;
    assert(object(slot), 'Legacy skill requires slot');
    const tools = {}, files = {};
    for (const [name, tool] of Object.entries(slot.tools ?? {})) {
      assert(object(tool) && object(tool.inputSchema) && object(tool.outputSchema) && tool.protocol === 'json-stdio', `Skill tool ${name} requires manual JSON-stdio adapter and explicit input/output contract; positional CLI is not a native tool`);
      assert(typeof tool.entry === 'string' && tool.entry && !isAbsolute(tool.entry) && !tool.entry.includes('\\') && tool.entry.split('/').every(part => part && part !== '.' && part !== '..'), `Unsafe skill tool entry ${name}`);
      const candidates = [resolve(dirname(record.path), tool.entry)];
      const sourceRelativePrefix = `library/skill/${record.id}/`;
      if (tool.entry.startsWith(sourceRelativePrefix)) candidates.push(resolve(dirname(record.path), tool.entry.slice(sourceRelativePrefix.length)));
      let entryPath;
      for (const candidate of candidates) {
        if (!contains(dirname(record.path), candidate)) continue;
        try { const real = await realpath(candidate); if (contains(dirname(record.path), real) && (await lstat(candidate)).isFile()) { entryPath = candidate; break; } } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      assert(entryPath, `Skill tool ${name} entry is missing or escapes its legacy package; manual file selection required`);
      const entry = `tools/${name}.mjs`;
      files[entry] = await readFile(entryPath);
      tools[name] = { description: tool.description ?? name, entry, inputSchema: tool.inputSchema, outputSchema: tool.outputSchema, ...(tool.timeoutMs === undefined ? {} : { timeoutMs: tool.timeoutMs }) };
      warning(record, `Tool ${name}: copied entry only; inspect imports and add any dependencies before use`);
    }
    return { body: normalizeSkillSpec({ format: 'slot-agents/skill', version: 1, id: body.id, title: body.title ?? body.id, description: body.description ?? '', tags: body.tags ?? [], context: slot.context ?? '', tools }), files };
  }
  async function convertAgent(record) {
    const body = record.body;
    const proseSkills = (body.skills ?? []).filter(value => typeof value === 'string');
    const skillRefs = (body.skills ?? []).filter(value => typeof value !== 'string');
    const context = [text(body.context), proseSkills.length ? `Legacy capability descriptions (not skill grants):\n${proseSkills.join('\n')}` : '', text(body.acceptanceHints) ? `Acceptance hints:\n${text(body.acceptanceHints)}` : ''].filter(Boolean).join('\n\n');
    if (body.loadPolicy) warning(record, 'Legacy loadPolicy is not an authority grant; review native host attachment policy');
    return { body: normalizeModuleSpec({ format: 'slot-agents/module', version: 1, id: body.id, title: body.title ?? body.id, description: body.description ?? '', tags: body.tags ?? [],
      positions: { worker: { role: 'Agent', context, tools: body.tools ?? {}, skills: await attached(record, [...skillRefs, ...(body.skillSlots ?? [])], 'skill'), documents: await attached(record, body.contextSlots ?? [], 'document'), consumes: [], produces: [] } }, entry: 'worker' }), files: {} };
  }
  async function convertWorkflow(record) {
    const body = record.body, flow = body.flow;
    assert(object(flow) && Array.isArray(flow.slots), 'Workflow body.flow.slots is required');
    assert(!flow.slots.some(slot => slot.extends || slot.inherits), 'Legacy agent inheritance requires manual resolution before migration');
    const slots = new Map(flow.slots.map(slot => [slot.id, slot]));
    assert(slots.size === flow.slots.length, 'Duplicate legacy slot id');
    const inputs = {}, positions = {}, uses = {}, wiring = [];
    for (const [name, declaration] of Object.entries(flow.inputs ?? {})) {
      const type = declaration.type === 'workflow' ? 'module' : declaration.type === 'template' ? 'agent' : declaration.type;
      const port = { type, description: declaration.description ?? '', required: declaration.required !== false, binding: 'instance' };
      if (own(declaration, 'default')) {
        const kind = inputKind[declaration.type];
        port.default = kind ? await remap(kind, declaration.default) : declaration.default;
      }
      inputs[name] = normalizePort(port);
    }
    const runtime = flow.extensions?.runtime ?? flow.extensions?.extensions?.runtime ?? {};
    for (const slot of flow.slots.filter(slot => slot.type === 'agent')) {
      assert(!slot.abstract, 'Abstract agent requires manual resolution');
      const config = { role: slot.role, context: slot.context ?? '', consumes: [], produces: [], skills: [], documents: [], tools: { allow: [], deny: [] } };
      const contexts = [config.context];
      for (const load of slot.loads ?? []) {
        if (object(load) && own(load, '$input')) {
          assert(Object.keys(load).length === 1 && own(inputs, load.$input), 'Invalid legacy input consumption');
          config.consumes.push(load.$input); continue;
        }
        if (object(load) && load.kind && inputKind[load.kind]) {
          const kind = inputKind[load.kind], mapped = await remap(kind, load);
          assert(kind === 'skill' || kind === 'document', 'Agent/module loads need manual composition');
          config[kind === 'skill' ? 'skills' : 'documents'].push(mapped); continue;
        }
        assert(typeof load === 'string' && slots.has(load), `Unresolved load ${JSON.stringify(load)} in ${slot.id}`);
        const resource = slots.get(load);
        assert(resource.type !== 'agent', 'Agent-to-agent context loads need manual projection');
        if (resource.context) contexts.push(`[Legacy ${resource.type} ${resource.id}]\n${resource.context}`);
        if (resource.type === 'tool') {
          assert(object(resource.tools) && Object.keys(resource.tools).every(key => ['allow', 'deny'].includes(key)), `Loaded tool ${resource.id} is not a fixed allow/deny policy`);
          config.tools.allow.push(...(resource.tools.allow ?? [])); config.tools.deny.push(...(resource.tools.deny ?? []));
        }
      }
      config.context = contexts.filter(Boolean).join('\n\n');
      config.tools.allow = [...new Set(config.tools.allow)]; config.tools.deny = [...new Set(config.tools.deny)];
      config.consumes = [...new Set(config.consumes)];
      if (runtime.roleTemplates?.[slot.role]) {
        const raw = runtime.roleTemplates[slot.role];
        const templateRecord = records.get(recordKey('employee', raw.id, raw.revision));
        const template = await convert(templateRecord);
        const worker = template.body.positions?.worker;
        assert(worker && worker.role === slot.role, 'Role template role mismatch');
        config.context = [worker.context, config.context].filter(Boolean).join('\n\n');
        config.skills.unshift(...(worker.skills ?? [])); config.documents.unshift(...(worker.documents ?? []));
        config.tools.allow = [...new Set([...(worker.tools?.allow ?? []), ...config.tools.allow])];
        config.tools.deny = [...new Set([...(worker.tools?.deny ?? []), ...config.tools.deny])];
      }
      positions[slot.id] = config;
    }
    const nested = flow['x-nested'] ?? flow.extensions?.['x-nested'] ?? {};
    for (const [alias, declaration] of Object.entries(nested)) {
      assert(object(declaration) && object(declaration.workflow), 'Invalid x-nested declaration');
      const module = await remap('workflow', declaration.workflow);
      const child = (await convert(records.get(recordKey('workflow', declaration.workflow.id, declaration.workflow.revision)))).body;
      const bindings = {};
      for (const name of Object.keys(declaration.inputs ?? {})) assert(own(child.interface.inputs, name), `Unknown nested input ${name}`);
      for (const [name, port] of Object.entries(child.interface.inputs)) {
        const value = declaration.inputs?.[name];
        const parentName = object(value) && own(value, '$input') ? value.$input : value === undefined && own(inputs, name) ? name : null;
        if (parentName) {
          assert(own(inputs, parentName), `Missing forwarded parent input ${parentName}`);
          wiring.push({ from: { instance: '$', port: parentName }, to: { instance: alias, port: name } });
        } else if (value !== undefined) {
          const kind = inputKind[port.type];
          bindings[name] = kind ? await remap(kind, value) : value;
        }
      }
      uses[alias] = { module, bindings };
      warning(record, `Nested ${alias}: dispatchFrom is not carried as authority; review host composition policy`);
    }
    const limits = {};
    for (const name of ['maxReviewRounds', 'maxSubordinates', 'maxAgents', 'maxAgentDepth', 'stallTimeoutMs', 'delegateSupervisor']) if (own(runtime, name)) limits[name] = runtime[name];
    warning(record, 'Manual output contract required: no legacy result envelope is inferred as interface.outputs');
    warning(record, 'Legacy graph/provision edges are not authority; role interactions derive from native host policy. Review static task/plan contexts and independent-review projection.');
    return { body: normalizeModuleSpec({ format: 'slot-agents/module', version: 1, id: body.id, title: body.title ?? flow.name ?? body.id, description: body.description ?? flow.description ?? '', tags: body.tags ?? [], interface: { inputs, outputs: {} }, positions, entry: flow.graph?.entry, uses, wiring, limits }), files: {} };
  }
  async function convert(record) {
    assert(record, 'Missing dependency record');
    const key = recordKey(record.kind, record.id, record.revision);
    if (converted.has(key)) return converted.get(key);
    assert(!active.has(key), `Cyclic legacy dependency at ${record.id}@${record.revision}`);
    active.add(key);
    try {
      let conversion;
      if (record.kind === 'workflow') conversion = await convertWorkflow(record);
      else if (record.kind === 'employee') conversion = await convertAgent(record);
      else if (record.kind === 'skill') conversion = await convertSkill(record);
      else conversion = { body: normalizeDocumentSpec({ format: 'slot-agents/document', version: 1, id: record.id, title: record.body.title ?? record.id, description: record.body.description ?? '', tags: record.body.tags ?? [], text: record.body.text }), files: {} };
      if (record.kind === 'workflow') await compileModule(conversion.body, {
        resolveModule: ref => apply ? library.resolve('modules', ref) : virtual.get(`modules:${ref.hash}`),
      });
      const entry = await publish(kindMap[record.kind], conversion.body, conversion.files);
      converted.set(key, entry);
      const item = { source: { kind: record.kind, id: record.id, revision: record.revision, hash: record.hash }, kind: kindMap[record.kind], target: exact(entry), manualReviewRequired: record.kind === 'workflow' || record.kind === 'employee', ...(apply ? {} : { pinsAreProvisional: true }), files: Object.keys(conversion.files) };
      report[apply ? 'published' : 'planned'].push(item);
      return entry;
    } finally { active.delete(key); }
  }
  for (const [key, record] of latest) {
    if ((invalidLatest.get(key) ?? 0) > record.revision) continue; // never silently fall back to an older valid revision
    try { await convert(record); }
    catch (error) { report.unresolved.push({ kind: record.kind, id: record.id, revision: record.revision, path: record.path, message: error.message }); }
  }
  report.complete = report.unresolved.length === 0;
  report.semanticReviewComplete = false;
  return report;
}

export async function main(argv = process.argv.slice(2)) {
  const options = { apply: false };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (flag === '--apply') options.apply = true;
    else if (flag === '--source-library' || flag === '--destination-library') {
      const value = argv[++index]; assert(value && !value.startsWith('--'), `${flag} requires a path`);
      options[flag === '--source-library' ? 'sourceLibrary' : 'destinationLibrary'] = value;
    } else throw new Error(`Unknown argument ${flag}`);
  }
  const report = await migrateModules(options);
  console.log(JSON.stringify(report, null, 2));
  return report.unresolved.length ? 2 : 0;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => { process.exitCode = code; }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
