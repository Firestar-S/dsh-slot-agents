import { canonical, clone } from '../store/canonical.js';

/**
 * Namespaced capability policy extension points.
 *
 * The core only knows tool names and intersection. A domain extension owns the
 * vocabulary, validates its opaque request, and decides which tools that request
 * makes eligible. The check is synchronous, deterministic and side-effect free:
 * it runs on the Host guard path and may be called more than once for one tool
 * attempt. Stateful provider semantics (for example "list before download")
 * belong inside the tool provider itself, not in this hook.
 */
export const CAPABILITY_API_VERSION = 1;
const NAME = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/;
const CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
const MAX_REASON = 600;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export class CapabilityPolicyError extends Error {
  constructor(code, message, details = {}) {
    super(`${code}: ${message}`);
    this.name = 'CapabilityPolicyError';
    this.code = String(code);
    this.details = details;
  }
}

/** Validate and detach the caller-owned request map. Empty/omitted is {}. */
export function normalizeAuthorization(value) {
  if (value === undefined || value === null) return {};
  if (!plain(value)) throw new CapabilityPolicyError('CAPABILITY_AUTHORIZATION_INVALID', 'authorization must be an object keyed by registered policy namespace');
  const normalized = {};
  for (const [namespace, request] of Object.entries(value)) {
    if (!NAME.test(namespace)) throw new CapabilityPolicyError('CAPABILITY_AUTHORIZATION_INVALID', `Invalid capability policy namespace "${namespace}"`);
    if (request === undefined) throw new CapabilityPolicyError('CAPABILITY_AUTHORIZATION_INVALID', `authorization.${namespace} is undefined`);
    try { canonical(request); }
    catch { throw new CapabilityPolicyError('CAPABILITY_AUTHORIZATION_INVALID', `authorization.${namespace} must be JSON-serializable`); }
    normalized[namespace] = clone(request);
  }
  return normalized;
}

function normalizeCompiled(value, provider) {
  if (!plain(value) || !Array.isArray(value.allow)) {
    throw new CapabilityPolicyError('CAPABILITY_POLICY_INVALID', `Capability policy ${provider.id} compile() must return { allow: string[] }`);
  }
  const allow = [];
  for (const name of value.allow) {
    if (typeof name !== 'string' || !provider.tools.includes(name)) {
      throw new CapabilityPolicyError('CAPABILITY_POLICY_INVALID', `Capability policy ${provider.id} tried to allow unknown tool ${JSON.stringify(name)}`);
    }
    if (!allow.includes(name)) allow.push(name);
  }
  let data;
  if (value.grant !== undefined) {
    try { canonical(value.grant); data = clone(value.grant); }
    catch { throw new CapabilityPolicyError('CAPABILITY_POLICY_INVALID', `Capability policy ${provider.id} returned a non-JSON grant`); }
  }
  return Object.freeze({
    allow: Object.freeze(allow),
    ...(data !== undefined ? { grant: data } : {}),
    ...(typeof value.summary === 'string' ? { summary: value.summary.slice(0, MAX_REASON) } : {}),
  });
}

function normalizeDenial(value, provider) {
  if (value === true) return null;
  if (value === false) return { allowed: false, code: 'CAPABILITY_DENIED', reason: `Capability policy ${provider.id} denied this invocation.` };
  if (plain(value) && value.allow === true) return null;
  if (plain(value) && value.allow === false) {
    const code = typeof value.code === 'string' && CODE.test(value.code) ? value.code : 'CAPABILITY_DENIED';
    const reason = typeof value.reason === 'string' && value.reason.trim()
      ? value.reason.trim().slice(0, MAX_REASON)
      : `Capability policy ${provider.id} denied this invocation.`;
    return { allowed: false, code, reason, ...(typeof value.remedy === 'string' && value.remedy.trim() ? { remedy: value.remedy.trim().slice(0, MAX_REASON) } : {}) };
  }
  return { allowed: false, code: 'CAPABILITY_POLICY_INVALID', reason: `Capability policy ${provider.id} returned an invalid check result; the tool was not run.` };
}

function describeError(provider, phase, error) {
  if (error instanceof CapabilityPolicyError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new CapabilityPolicyError('CAPABILITY_POLICY_ERROR', `Capability policy ${provider.id} ${phase} failed: ${message.slice(0, MAX_REASON)}`);
}

export class CapabilityPolicies {
  constructor({ onChange = () => {} } = {}) {
    this.providers = new Map();
    this.owners = new Map();
    this.revision = 0;
    this.onChange = onChange;
  }

  /**
   * Register one private domain policy. The returned function is idempotent and
   * is suitable as a Cordis ctx.effect disposer.
   */
  register(spec) {
    if (!plain(spec)) throw new TypeError('Capability policy registration must be an object');
    const id = spec.id;
    if (typeof id !== 'string' || !NAME.test(id)) throw new TypeError('Capability policy id must be a lowercase dot-separated namespace');
    if (this.providers.has(id)) throw new Error(`Capability policy namespace already registered: ${id}`);
    if (typeof spec.version !== 'string' || !spec.version.trim()) throw new TypeError(`Capability policy ${id} requires a version`);
    if (typeof spec.compile !== 'function') throw new TypeError(`Capability policy ${id} requires compile(request, context)`);
    if (spec.check !== undefined && typeof spec.check !== 'function') throw new TypeError(`Capability policy ${id} check must be a function`);
    if (!Array.isArray(spec.tools) || !spec.tools.length || new Set(spec.tools).size !== spec.tools.length || spec.tools.some(name => typeof name !== 'string' || !name.trim())) {
      throw new TypeError(`Capability policy ${id} requires a unique non-empty tools array`);
    }
    for (const name of spec.tools) {
      if (this.owners.has(name)) throw new Error(`Tool ${name} is already governed by capability policy ${this.owners.get(name).id}`);
    }
    const provider = Object.freeze({
      id,
      version: spec.version.trim(),
      tools: Object.freeze([...spec.tools]),
      description: typeof spec.description === 'string' ? spec.description.slice(0, MAX_REASON) : '',
      compile: spec.compile,
      ...(spec.check ? { check: spec.check } : {}),
    });
    this.providers.set(id, provider);
    for (const name of provider.tools) this.owners.set(name, provider);
    this.revision++;
    this.onChange();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.providers.get(id) !== provider) return;
      this.providers.delete(id);
      for (const name of provider.tools) if (this.owners.get(name) === provider) this.owners.delete(name);
      this.revision++;
      this.onChange();
    };
  }

  owner(name) { return this.owners.get(name); }
  list() {
    return [...this.providers.values()].map(provider => ({ id: provider.id, version: provider.version, tools: [...provider.tools], description: provider.description }));
  }

  /**
   * Compile the persisted request against the currently installed extensions.
   * Unknown namespaces and malformed grants fail before a call or tool runs.
   */
  compile(authorization = {}, context = {}) {
    const request = normalizeAuthorization(authorization);
    for (const namespace of Object.keys(request)) {
      if (!this.providers.has(namespace)) {
        throw new CapabilityPolicyError('CAPABILITY_POLICY_UNAVAILABLE', `No capability policy is registered for namespace ${namespace}`, { namespace });
      }
    }
    const grants = new Map(), summaries = [];
    const frozenContext = Object.freeze({ ...context });
    for (const provider of this.providers.values()) {
      if (!Object.hasOwn(request, provider.id)) {
        grants.set(provider.id, { missing: true, allow: Object.freeze([]) });
        summaries.push({ id: provider.id, version: provider.version, status: 'missing', allow: [] });
        continue;
      }
      let compiled;
      try { compiled = normalizeCompiled(provider.compile(clone(request[provider.id]), frozenContext), provider); }
      catch (error) { throw describeError(provider, 'compile', error); }
      grants.set(provider.id, { ...compiled, missing: false });
      summaries.push({ id: provider.id, version: provider.version, status: 'ready', allow: [...compiled.allow], ...(compiled.summary ? { summary: compiled.summary } : {}) });
    }
    return { request, grants, summaries, context: frozenContext };
  }

  /** Whether the compiled request makes a tool eligible for visibility. */
  allows(compiled, name) {
    const provider = this.owner(name);
    if (!provider) return { allowed: true };
    const grant = compiled.grants.get(provider.id);
    let failure;
    if (!grant || grant.missing) failure = { allowed: false, code: 'CAPABILITY_GRANT_MISSING', source: provider.id, reason: `Tool "${name}" is governed by capability policy ${provider.id}, but this call did not supply authorization.${provider.id}.` };
    else if (!grant.allow.includes(name)) failure = { allowed: false, code: 'CAPABILITY_NOT_IN_GRANT', source: provider.id, reason: `Capability policy ${provider.id} did not grant tool "${name}" for this call.` };
    if (failure) return failure;
    return { allowed: true, source: provider.id };
  }

  /**
   * Final per-invocation decision. The Host calls this before exposing or
   * executing a governed tool; a thrown/invalid check always fails closed.
   */
  evaluate(compiled, name, invocation = {}) {
    const allowed = this.allows(compiled, name);
    if (!allowed.allowed) return allowed;
    const provider = this.owner(name);
    if (!provider?.check) return allowed;
    const grant = compiled.grants.get(provider.id);
    let checked;
    try {
      checked = provider.check(Object.freeze({
        ...invocation,
        tool: name,
        request: clone(compiled.request[provider.id]),
        grant: Object.freeze({ allow: [...grant.allow], ...(grant.grant !== undefined ? { data: clone(grant.grant) } : {}) }),
      }));
      const denial = normalizeDenial(checked, provider);
      return denial ? { ...denial, source: provider.id } : { allowed: true, source: provider.id };
    } catch (error) {
      return { allowed: false, code: error?.code && CODE.test(error.code) ? error.code : 'CAPABILITY_POLICY_ERROR', source: provider.id,
        reason: `Capability policy ${provider.id} check failed: ${(error instanceof Error ? error.message : String(error)).slice(0, MAX_REASON)}` };
    }
  }
}

export function formatCapabilityDenial(denial) {
  if (!denial || denial.allowed !== false) return null;
  return `Unauthorized: ${denial.code}: ${denial.reason}${denial.remedy ? ` ${denial.remedy}` : ''}`;
}
