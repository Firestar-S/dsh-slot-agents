import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { canonical, clone, sha256 } from '../store/canonical.js';
import { rawHash } from '../store/crypto.js';
import { SAFE_RELATIVE_PATH } from '../store/path-guard.js';
import { normalizePort, validatePortValue } from './ports.js';
import { PackageStore } from '../store/package-store.js';
import { compileModule } from './compiler.js';

const MAX_BYTES = 1024 * 1024;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const assert = (condition, message) => { if (!condition) throw new TypeError(message); };

/** Readable host-safe namespace, bounded to 64 characters; detect collisions below. */
export function packageToolName(alias, name) {
  assert(typeof alias === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,23}$/.test(alias), 'Tool alias must be 1–24 ASCII letters/digits/underscores, starting with a letter');
  assert(typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_-]{0,35}$/.test(name), 'Invalid package tool name (maximum 36 characters)');
  const suffix = createHash('sha256').update(canonical([alias, name])).digest('hex').slice(0, 8);
  return `${alias.slice(0, 20)}__${name.slice(0, 32)}__${suffix}`;
}

function normalizeToolDeclaration(value, name) {
  value = clone(value);
  assert(object(value), `Tool ${name} declaration must be data-only`);
  for (const key of Object.keys(value)) assert(['description', 'entry', 'inputSchema', 'outputSchema', 'timeoutMs'].includes(key), `Unsupported tool declaration field ${key}`);
  assert(typeof value.description === 'string' && value.description.trim(), `Tool ${name} description is required`);
  assert(SAFE_RELATIVE_PATH(value.entry), `Tool ${name} entry must be package-relative`);
  assert(object(value.inputSchema) && object(value.outputSchema), `Tool ${name} requires input and output schemas`);
  assert(value.inputSchema.type === 'object', `Tool ${name} inputSchema must have type object`);
  normalizePort({ type: 'opaque', schema: value.inputSchema }, `${name}.input`);
  normalizePort({ type: 'opaque', schema: value.outputSchema }, `${name}.output`);
  const timeoutMs = value.timeoutMs ?? 120000;
  assert(Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 3600000, `Tool ${name} timeout is invalid`);
  return { ...value, timeoutMs };
}

function standaloneDeclaration({ format, version, id, title, tags, ...implementation }) {
  assert(format === 'slot-agents/tool' && version === 1, 'Unsupported standalone tool format');
  return normalizeToolDeclaration(implementation, id);
}

export function normalizeToolSpec(input) {
  const value = clone(input);
  assert(object(value) && typeof value.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value.id), 'Invalid tool id');
  const { id, title = id, tags = [] } = value;
  assert(typeof title === 'string' && title.trim() && Array.isArray(tags) && tags.every(t => typeof t === 'string' && t.trim()), 'Invalid tool metadata');
  return { format: 'slot-agents/tool', version: 1, id, title, tags, ...standaloneDeclaration(value) };
}

async function readRegular(path) {
  const info = await lstat(path);
  assert(info.isFile() && !info.isSymbolicLink(), `Tool package file must be regular, not a symlink: ${path}`);
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    assert(opened.isFile() && opened.dev === info.dev && opened.ino === info.ino, 'Tool package file changed during read');
    return await handle.readFile();
  } finally { await handle.close(); }
}

async function verifyPackageFiles(root, files, prefix = '') {
  const actual = [];
  for (const item of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isDirectory()) actual.push(...await verifyPackageFiles(root, files, path));
    else {
      assert(item.isFile() && !item.isSymbolicLink(), 'Tool package contains symlink or nonregular resource');
      if (path === 'manifest.json') continue;
      assert(Object.hasOwn(files, path), `Tool package contains unowned resource ${path}`);
      assert(rawHash(await readRegular(join(root, path))) === files[path], `Tool package resource digest mismatch: ${path}`);
      actual.push(path);
    }
  }
  return actual;
}

async function entryPath(entry, declaration, localName) {
  const root = resolve(entry.packageRoot);
  assert((await lstat(root)).isDirectory() && !(await lstat(root)).isSymbolicLink(), 'packageRoot must be a real directory');
  const canonicalRoot = await realpath(root);
  // Root may contain host aliases, but every package-owned component must be
  // literal and non-symlink. The resolved entry must still be strictly inside.
  let path = canonicalRoot;
  const parts = declaration.entry.split('/');
  for (let i = 0; i < parts.length; i++) {
    path = join(path, parts[i]);
    const info = await lstat(path);
    assert(!info.isSymbolicLink() && (i === parts.length - 1 ? info.isFile() : info.isDirectory()), 'Tool entry contains symlink or nonregular source');
  }
  const resolved = await realpath(path);
  const inside = relative(canonicalRoot, resolved);
  assert(inside && !inside.startsWith(`..${sep}`) && inside !== '..' && !isAbsolute(inside), 'Tool entry escapes packageRoot');
  // Recheck the pinned manifest and implementation before each execution. This
  // is tamper-evidence, not a sandbox for trusted package scripts or an openat
  // defense against a hostile ancestor rename between filesystem syscalls.
  const manifest = JSON.parse((await readRegular(join(canonicalRoot, 'manifest.json'))).toString('utf8'));
  const { digest, ...payload } = manifest;
  assert(manifest.format === 'slot-agents/package' && manifest.version === 1 && manifest.id === entry.id && manifest.revision === entry.revision &&
    digest === entry.hash && sha256(payload) === digest, 'Pinned tool package manifest mismatch');
  assert(object(manifest.files) && Object.hasOwn(manifest.files, declaration.entry), 'Tool entry is not owned by the package manifest');
  assert(rawHash(await readRegular(resolved)) === manifest.files[declaration.entry], 'Tool implementation digest mismatch');
  // Node entrypoints can import helpers, JSON and package.json. Pinning only the
  // entry script lets changed resources execute under an unchanged package ref.
  const actual = await verifyPackageFiles(canonicalRoot, manifest.files);
  assert(canonical(actual.sort()) === canonical(Object.keys(manifest.files).sort()), 'Tool package file inventory mismatch');
  assert(manifest.definition === 'definition.json', 'Tool package definition path mismatch');
  let definition = JSON.parse((await readRegular(join(canonicalRoot, manifest.definition))).toString('utf8'));
  if (definition.format === 'slot-agents/module' && definition.extends) {
    // The runtime passes resolved declarations for derived module packages.
    // Reproduce that resolution from exact packages rather than trusting body.
    const library = dirname(dirname(dirname(canonicalRoot)));
    const store = new PackageStore({ workspace: library, root: library });
    const resolveRef = kind => async ref => {
      const value = await store.get(kind, ref.id, ref.revision);
      assert(value.hash === ref.hash, 'Tool base package digest mismatch');
      return value;
    };
    definition = await compileModule(definition, { resolveModule: resolveRef('modules'), resolveTool: resolveRef('tools') });
  }
  if (definition.format === 'slot-agents/tool') {
    assert(manifest.kind === 'tools' && definition.id === entry.id, 'Tool package identity mismatch');
    definition = { tools: { [localName]: standaloneDeclaration(definition) } };
  }
  assert(object(definition.tools) && Object.hasOwn(definition.tools, localName) &&
    canonical(declaration) === canonical(normalizeToolDeclaration(definition.tools[localName], localName)), 'Tool declaration identity mismatch');
  return { root: canonicalRoot, path: resolved };
}

function executeNode(path, root, input, { signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('Tool execution aborted before start')); return; }
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    const child = spawn(process.execPath, [path], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let failure;
    let settled = false;
    let timer;
    const abort = () => stop(new Error('Tool execution aborted; external effects are not rolled back'));
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(result);
    };
    const stop = error => {
      failure ??= error;
      child.kill('SIGKILL');
      // An implementation may spawn descendants inheriting its pipes. Do not
      // let those descriptors defeat this invocation's timeout after Node dies.
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      finish(failure);
    };
    timer = setTimeout(() => stop(new Error(`Tool timed out after ${timeoutMs}ms; external effects are not rolled back`)), timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on('data', bytes => {
      stdoutBytes += bytes.length;
      if (stdoutBytes > MAX_BYTES) stop(new Error('Tool stdout exceeded 1 MiB limit'));
      else stdout.push(bytes);
    });
    child.stderr.on('data', bytes => {
      stderrBytes += bytes.length;
      if (stderrBytes > MAX_BYTES) stop(new Error('Tool stderr exceeded 1 MiB limit'));
      else stderr.push(bytes);
    });
    child.stdin.on('error', error => { failure ??= new Error(`Tool input failed: ${error.message}`); });
    child.once('error', error => finish(error));
    child.once('close', (code, terminatedBy) => {
      if (failure) return finish(failure);
      if (code !== 0) return finish(new Error(`Tool subprocess failed (${terminatedBy ?? code}): ${Buffer.concat(stderr).toString('utf8').slice(0, 4096)}`));
      try { finish(null, JSON.parse(Buffer.concat(stdout).toString('utf8'))); }
      catch (error) { finish(new Error(`Tool stdout must contain exactly one JSON value: ${error.message}`)); }
    });
    child.stdin.end(`${input}\n`);
  });
}

/**
 * Materialize implementation declarations, not authority. The host's authorize
 * callback must check current role/assignment/tool policy for each invocation.
 * Scripts are normal Node programs with host-user privileges, not sandboxed;
 * cancellation/timeout does not compensate any external effects already made.
 */
export function hostOutputSchema(schema) {
  // Host enforces a narrower JSON Schema subset than native package ports.
  // Keep native bounds in execute/render validation; project only the Host
  // presentation contract rather than weakening the package's own contract.
  const result = {};
  for (const [key, value] of Object.entries(schema)) {
    if (['minimum', 'maximum', 'minItems', 'maxItems'].includes(key)) continue;
    if (key === 'properties') result.properties = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, hostOutputSchema(child)]));
    else if (key === 'items') result.items = hostOutputSchema(value);
    else result[key] = clone(value);
  }
  return result;
}

export async function materializePackageTools(entry, { alias, authorize, toolName = 'run' } = {}) {
  assert(entry && typeof entry.packageRoot === 'string' && entry.packageRoot && object(entry.body), 'A verified native package entry is required');
  // Asset ids allow hyphens, dots, numeric prefixes and longer names than Host
  // aliases. Keep already valid aliases stable; hash the rest without collisions.
  alias ??= /^[A-Za-z][A-Za-z0-9_]{0,23}$/.test(entry.id) ? entry.id : `pkg_${sha256(entry.id).slice(0, 20)}`;
  const body = clone(entry.body);
  if (body.format === 'slot-agents/tool') body.tools = { [toolName]: standaloneDeclaration(body) };
  const pinned = clone({ id: entry.id, revision: entry.revision, hash: entry.hash, packageRoot: entry.packageRoot });
  assert(object(body.tools ?? {}), 'Package tools must be declarations, not a policy list');
  const tools = [];
  const names = new Set();
  for (const [localName, raw] of Object.entries(body.tools ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const name = packageToolName(alias, localName);
    assert(!names.has(name), `Package tool namespace collision: ${name}`);
    names.add(name);
    const spec = normalizeToolDeclaration(raw, localName);
    await entryPath(pinned, spec, localName);
    // Keep private schema snapshots separate from host-visible editable objects.
    const inputPort = { type: 'opaque', schema: spec.inputSchema };
    const outputPort = { type: 'opaque', schema: spec.outputSchema };
    const checkAuthority = async exec => {
      if (exec?.signal?.aborted) throw new Error('Tool execution aborted');
      if (typeof authorize !== 'function' || await authorize(name, exec) !== true) throw new Error(`Unauthorized package tool '${name}'`);
      if (exec?.signal?.aborted) throw new Error('Tool execution aborted');
    };
    tools.push({
      name, description: spec.description, parameters: clone(spec.inputSchema),
      output: { schema: hostOutputSchema(spec.outputSchema), render: (_args, value) => [{ type: 'text', text: canonical(validatePortValue(outputPort, value, `${name} output`)) }] },
      async execute(args, exec = {}) {
        await checkAuthority(exec);
        const input = canonical(validatePortValue(inputPort, args, `${name} input`));
        assert(Buffer.byteLength(input) <= MAX_BYTES, 'Tool input exceeded 1 MiB limit');
        const source = await entryPath(pinned, spec, localName);
        await checkAuthority(exec);
        const result = await executeNode(source.path, source.root, input, { signal: exec.signal, timeoutMs: spec.timeoutMs });
        const checked = validatePortValue(outputPort, result, `${name} output`);
        await checkAuthority(exec);
        return checked;
      },
    });
  }
  return tools;
}

/** Context and actual tool implementations travel together; neither grants use. */
export async function materializeSkill(entry, options = {}) {
  assert(entry?.body?.format === 'slot-agents/skill' && entry.body.version === 1, 'A native skill package is required');
  assert(typeof entry.body.context === 'string', 'Skill context must be a string');
  return { context: entry.body.context, tools: await materializePackageTools(entry, options) };
}
