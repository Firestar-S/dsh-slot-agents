import { normalizeBinding, normalizeExactRef } from '../module/ports.js';

const depFormats = { modules: 'slot-agents/module', skills: 'slot-agents/skill', documents: 'slot-agents/document', tools: 'slot-agents/tool' };
const depKinds = new Set(Object.keys(depFormats));
const depPortKinds = new Map([['skill', 'skills'], ['document', 'documents'], ['module', 'modules']]);
const depObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// JSON tuple encoding cannot conflate kinds, revisions, hashes or delimiters.
const depKey = (kind, ref) => JSON.stringify([kind, ref.id, ref.revision, ref.hash]);
const depFailure = error => {
  if (error?.code === 'PACKAGE_NOT_FOUND' || error?.code === 'ENOENT') return ['PACKAGE_NOT_FOUND', 'Exact dependency package was not found.'];
  if (/digest|hash|integrity/i.test(String(error?.message ?? ''))) return ['PACKAGE_INTEGRITY', 'Exact dependency package failed integrity verification.'];
  return ['RESOLVE_FAILED', 'Exact dependency package could not be read or verified.'];
};

/**
 * Read authored exact-reference dependencies, not an effective compiled spec.
 * `resolved` means readable with the requested identity, never executable/valid.
 * The library is the byte-verification authority; no fallback to latest, compile,
 * publication, tools or runtime capabilities is used. Only whitelisted metadata
 * leaves this function, including on failure (resolver messages are not echoed).
 */
export async function readAssetDependencies(library, { kind, ref }, { maxNodes = 100, maxDepth = 12 } = {}) {
  if (!depKinds.has(kind)) throw new TypeError('Unknown dependency asset kind');
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 1 || maxNodes > 10000) throw new TypeError('maxNodes must be an integer from 1 to 10000');
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0 || maxDepth > 100) throw new TypeError('maxDepth must be an integer from 0 to 100');
  if (typeof library?.resolve !== 'function') throw new TypeError('An exact asset resolver is required');
  const rootRef = normalizeExactRef(ref), root = depKey(kind, rootRef);
  const nodes = [], edges = [], errors = [], seen = new Map(), active = new Set();
  // Private traversal state only. Never copy input contracts into the response.
  const inputs = new Map();
  let truncated = false;
  const truncate = () => { truncated = true; };
  const fail = (key, code, message) => errors.push({ key, code, message });

  async function visit(nodeKind, exact, depth, incoming) {
    const key = depKey(nodeKind, exact);
    if (depth > maxDepth || (!seen.has(key) && nodes.length >= maxNodes)) { truncate(); return; }
    if (incoming) edges.push({ ...incoming, to: key, ...(active.has(key) ? { cycle: true } : {}) });
    if (active.has(key)) { fail(key, 'DEPENDENCY_CYCLE', 'An authored dependency cycle was detected.'); return; }
    if (seen.has(key)) return inputs.get(key);
    const node = { key, kind: nodeKind, ref: { ...exact }, title: exact.id, status: 'error' };
    seen.set(key, node); nodes.push(node);
    let body;
    try {
      // Give the resolver its own ref, never the caller's object or node metadata.
      const entry = await library.resolve(nodeKind, { ...exact });
      if (!depObject(entry) || !depObject(entry.body)) throw new Error('Invalid dependency envelope');
      for (const field of ['id', 'revision', 'hash']) if (Object.hasOwn(entry, field) && entry[field] !== exact[field]) throw new Error('Exact identity hash mismatch');
      body = entry.body;
      if (body.id !== exact.id || body.format !== depFormats[nodeKind] || body.version !== 1) throw new Error('Invalid dependency definition');
      if (typeof body.title === 'string') node.title = body.title;
      node.status = 'resolved';
    } catch (error) { fail(key, ...depFailure(error)); return; }
    if (nodeKind !== 'modules') return;
    active.add(key);
    const follow = async (targetKind, targetRef, relation, position) => {
      let exactTarget;
      try { exactTarget = normalizeExactRef(targetRef); }
      catch { fail(key, 'INVALID_REFERENCE', 'An authored dependency is not an exact reference.'); return; }
      return visit(targetKind, exactTarget, depth + 1, { from: key, relation, ...(position === undefined ? {} : { position }) });
    };
    const binding = async (port, value, relation, position) => {
      if (typeof port?.type !== 'string') { fail(key, 'UNKNOWN_PORT', 'Dependency port type is unavailable.'); return; }
      let normalized;
      try { normalized = normalizeBinding(port, value); }
      catch { fail(key, 'INVALID_REFERENCE', 'An authored port binding is invalid.'); return; }
      if (normalized.kind !== 'reference') return;
      const targetKind = depPortKinds.get(port.type);
      if (!targetKind) { fail(key, 'UNKNOWN_REFERENCE_KIND', 'Reference has no native catalog kind.'); return; }
      await follow(targetKind, normalized.ref, relation, position);
    };
    const defaults = async (config, position) => {
      for (const side of ['inputs', 'outputs']) {
        const ports = config[side];
        if (ports === undefined) continue;
        if (!depObject(ports)) { fail(key, 'INVALID_REFERENCE', 'An authored port map is invalid.'); continue; }
        for (const port of Object.values(ports)) {
          if (!depObject(port)) { fail(key, 'INVALID_REFERENCE', 'An authored port is invalid.'); continue; }
          if (Object.hasOwn(port, 'default')) await binding(port, port.default, 'default', position);
        }
      }
    };
    const resources = async (config, position) => {
      for (const resourceKind of ['skills', 'documents']) {
        if (config[resourceKind] === undefined) continue;
        if (!Array.isArray(config[resourceKind])) { fail(key, 'INVALID_REFERENCE', 'An authored dependency list is invalid.'); continue; }
        for (const target of config[resourceKind]) await follow(resourceKind, target, resourceKind, position);
      }
    };
    // Only look up declared input types, including exact, readable bases.
    // No compilation or inference from the shape of arbitrary inline data.
    const base = body.extends != null ? await follow(nodeKind, body.extends, 'extends') : undefined;
    const declared = new Map(base);
    if (depObject(body.interface?.inputs)) for (const [name, port] of Object.entries(body.interface.inputs)) declared.set(name, port);
    inputs.set(key, declared);
    if (body.interface !== undefined && !depObject(body.interface)) fail(key, 'INVALID_REFERENCE', 'An authored interface is invalid.');
    else await defaults(body.interface ?? {});
    for (const [alias, tool] of Object.entries(body.tools ?? {})) {
      if (tool?.source === 'library') await follow('tools', tool.ref, 'tools', alias);
    }
    {
      if (body.uses !== undefined && !depObject(body.uses)) fail(key, 'INVALID_REFERENCE', 'An authored module dependency map is invalid.');
      else for (const [alias, use] of Object.entries(body.uses ?? {})) {
        const child = await follow('modules', use?.module, 'module', alias);
        if (use?.bindings === undefined) continue;
        if (!depObject(use.bindings)) { fail(key, 'INVALID_REFERENCE', 'An authored binding map is invalid.'); continue; }
        if (!child) continue; // Already recorded a cycle, resolution error or traversal limit.
        for (const [name, value] of Object.entries(use.bindings)) await binding(child.get(name), value, 'binding', alias);
      }
      if (body.positions !== undefined && !depObject(body.positions)) fail(key, 'INVALID_REFERENCE', 'An authored position map is invalid.');
      else for (const [position, config] of Object.entries(body.positions ?? {})) {
        if (!depObject(config)) { fail(key, 'INVALID_REFERENCE', 'An authored position is invalid.'); continue; }
        await resources(config, position);
        await defaults(config, position);
      }
    }
    active.delete(key);
    return declared;
  }
  await visit(kind, rootRef, 0);
  const resolved = nodes.filter(node => node.status === 'resolved').length;
  if (truncated) fail(root, 'DEPENDENCY_LIMIT', 'Dependency traversal was truncated by the node or depth limit.');
  return { root, nodes, edges, errors, readOnly: true, executed: false, truncated,
    limits: { maxNodes, maxDepth }, coverage: { complete: errors.length === 0 && !truncated, truncated, resolved, failed: nodes.length - resolved } };
}
