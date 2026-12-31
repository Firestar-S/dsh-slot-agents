import { clone } from '../store/canonical.js';
import { ALL_ROLES, isEntryRole, ROLE } from '../core/roles.js';
import { FILE_EDITING_TOOLS } from '../core/taxonomy.js';
import { normalizeDisplayName } from '../core/names.js';
import { normalizeExactRef, normalizePorts, validatePortName } from './ports.js';

export { normalizeExactRef } from './ports.js';
export const MODULE_FORMAT = 'slot-agents/module';
export const SPEC_VERSION = 1;
export const DEFAULT_LIMITS = Object.freeze({
  maxReviewRounds: 3, maxPlanRevisions: 3, maxSubordinates: 7, maxAgents: 16, maxAgentDepth: 4,
  stallTimeoutMs: 180000, maxContextEvents: 400, maxActiveChildCalls: 4, delegateSupervisor: false,
  maxTokens: 500000, maxRequests: 100, maxDurationMs: 3600000,
  // L2 final verification is on by default. `strict` never auto-approves, while
  // `standard` lets deterministic low-risk provisioning (hire/release) skip the
  // model Reviewer; `aggressive` additionally allows exact composition and
  // read-only work to pass on the policy signature alone.
  reviewMode: 'gated', reviewPolicy: 'standard',
});
const own = (value, key) => Object.hasOwn(value, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const assert = (condition, message) => { if (!condition) throw new TypeError(message); };
const checkKeys = (value, allowed, label) => {
  assert(object(value), `${label} must be an object`);
  for (const key of Object.keys(value)) assert(allowed.includes(key), `${label}: unknown field ${key}`);
};
const strings = (value, label) => {
  assert(Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim()), `${label} must be an array of nonempty strings`);
  assert(new Set(value).size === value.length, `${label} has duplicates`);
  return value;
};
const text = (value, label, fallback = '') => {
  assert(value === undefined || typeof value === 'string', `${label} must be a string`);
  return value ?? fallback;
};
const identityKeys = ['format', 'version', 'id', 'title', 'description', 'tags'];
const configKeys = ['role', 'context', 'skills', 'documents', 'tools', 'permissions', 'inputs', 'outputs', 'reviewCriteria', 'displayName'];
const permissionPresets = ['inherit', 'read-only', 'workspace-write', 'danger-full-access'];
const REVIEW_CRITERIA_LIMIT = 8192;

/** A read-only position narrows its own grants, never its siblings or the signed call. */
export function isReadOnlyPosition(spec, callReadOnly = false) {
  return callReadOnly === true || spec?.permissions?.preset === 'read-only';
}

function identity(value, format) {
  assert(value.format === format && value.version === SPEC_VERSION, `unsupported ${format} format/version`);
  assert(typeof value.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value.id) && !['__proto__', 'prototype', 'constructor'].includes(value.id), 'id must be a safe nonempty id');
  return { format, version: SPEC_VERSION, id: value.id, title: text(value.title, 'title', value.id), description: text(value.description, 'description'), tags: strings(value.tags ?? [], 'tags') };
}

function toolPolicy(value = {}, label = 'tools') {
  checkKeys(value, ['allow', 'deny'], label);
  const allow = strings(value.allow ?? [], `${label}.allow`), deny = strings(value.deny ?? [], `${label}.deny`);
  // Deny may overlap allow: runtime intersection must keep deny authoritative.
  return { allow, deny };
}

function positionConfig(value, label, partial = false) {
  const result = {};
  if (!partial || own(value, 'role')) {
    assert(ALL_ROLES.includes(value.role), `${label}.role must be one of ${ALL_ROLES.join(', ')}`);
    result.role = value.role;
  }
  if (!partial || own(value, 'context')) result.context = text(value.context, `${label}.context`);
  for (const key of ['skills', 'documents']) if (!partial || own(value, key)) {
    assert(Array.isArray(value[key] ?? []), `${label}.${key} must be an array`);
    result[key] = (value[key] ?? []).map((ref, index) => normalizeExactRef(ref, `${label}.${key}[${index}]`));
    const seen = new Set(result[key].map(ref => `${ref.id}@${ref.revision}:${ref.hash}`));
    assert(seen.size === result[key].length, `${label}.${key} has duplicate references`);
  }
  if (!partial || own(value, 'tools')) result.tools = toolPolicy(value.tools, `${label}.tools`);
  // Omission must leave existing signed module definitions byte-for-byte unchanged.
  if (own(value, 'permissions')) {
    assert(result.role === ROLE.Agent, `${label}.permissions is only valid on an Agent position`);
    checkKeys(value.permissions, ['preset'], `${label}.permissions`);
    const { preset } = value.permissions;
    assert(own(value.permissions, 'preset') && permissionPresets.includes(preset),
      `${label}.permissions.preset must be one of ${permissionPresets.join(', ')}`);
    result.permissions = { preset };
  }
  for (const key of ['inputs', 'outputs']) if (!partial || own(value, key)) result[key] = normalizePorts(value[key] ?? {}, `${label}.${key}`);
  if (!partial || own(value, 'displayName')) {
    const displayName = normalizeDisplayName(value.displayName, `${label}.displayName`);
    if (displayName) result.displayName = displayName;
  }
  if (!partial || own(value, 'reviewCriteria')) {
    const criteria = text(value.reviewCriteria, `${label}.reviewCriteria`);
    assert(criteria.length <= REVIEW_CRITERIA_LIMIT, `${label}.reviewCriteria exceeds ${REVIEW_CRITERIA_LIMIT} characters`);
    result.reviewCriteria = criteria;
  }
  return result;
}

function position(value, label) {
  checkKeys(value, [...configKeys, 'consumes', 'produces'], label);
  const result = positionConfig(value, label);
  // Only the independent Reviewer may carry module-authored review criteria.
  // The text is part of the signed definition, so it is trusted authoring, not
  // runtime data from the Supervisor.
  assert(!result.reviewCriteria || result.role === ROLE.Reviewer, `${label}.reviewCriteria is only valid on a Reviewer position`);
  for (const key of ['consumes', 'produces']) result[key] = strings(value[key] ?? [], `${label}.${key}`).map(name => validatePortName(name, `${label}.${key}`));
  return result;
}

const LIMIT_RANGES = [['maxReviewRounds', 1, 20], ['maxPlanRevisions', 0, 10], ['maxSubordinates', 1, 64], ['maxAgents', 1, 128], ['maxAgentDepth', 1, 16], ['stallTimeoutMs', 30000, 3600000], ['maxContextEvents', 50, 10000], ['maxActiveChildCalls', 1, 16],
  ['maxTokens', 500000, Number.MAX_SAFE_INTEGER], ['maxRequests', 1, Number.MAX_SAFE_INTEGER], ['maxDurationMs', 1, Number.MAX_SAFE_INTEGER]];
const REVIEW_MODES = ['gated', 'verify-only', 'off'];
const REVIEW_POLICIES = ['strict', 'standard', 'aggressive'];
/**
 * Persist only authored limits. Defaults are applied at runtime by moduleLimits,
 * so adding a new default never rewrites published packages or makes an older
 * host reject a newer package (and vice versa).
 */
function limits(value = {}) {
  checkKeys(value, Object.keys(DEFAULT_LIMITS), 'limits');
  const result = {};
  for (const [key, min, max] of LIMIT_RANGES) {
    if (!own(value, key)) continue;
    assert(Number.isSafeInteger(value[key]) && value[key] >= min && value[key] <= max, `limits.${key} must be an integer from ${min} to ${max}`);
    result[key] = value[key];
  }
  if (own(value, 'delegateSupervisor')) {
    assert(typeof value.delegateSupervisor === 'boolean', 'limits.delegateSupervisor must be boolean');
    result.delegateSupervisor = value.delegateSupervisor;
  }
  if (own(value, 'reviewMode')) {
    assert(REVIEW_MODES.includes(value.reviewMode), `limits.reviewMode must be one of ${REVIEW_MODES.join(', ')}`);
    result.reviewMode = value.reviewMode;
  }
  if (own(value, 'reviewPolicy')) {
    assert(REVIEW_POLICIES.includes(value.reviewPolicy), `limits.reviewPolicy must be one of ${REVIEW_POLICIES.join(', ')}`);
    result.reviewPolicy = value.reviewPolicy;
  }
  return result;
}

/** Effective policy for one definition: authored overrides on top of defaults. */
export function moduleLimits(input) {
  const spec = input?.format === MODULE_FORMAT && input.limits ? input : normalizeModuleSpec(input);
  return { ...DEFAULT_LIMITS, ...(spec.limits ?? {}) };
}

function inheritedModule(value) {
  const metadata = identity(value, MODULE_FORMAT);
  const result = { format: metadata.format, version: metadata.version, id: metadata.id, extends: normalizeExactRef(value.extends, 'ModuleSpec.extends') };
  if (own(value, 'parallelRead')) result.parallelRead = parallelRead(value.parallelRead);
  for (const key of ['title', 'description', 'tags']) if (own(value, key)) result[key] = metadata[key];
  if (own(value, 'interface')) {
    checkKeys(value.interface, ['inputs', 'outputs'], 'interface'); result.interface = {};
    for (const key of ['inputs', 'outputs']) if (own(value.interface, key)) result.interface[key] = normalizePorts(value.interface[key], `interface.${key}`);
  }
  if (own(value, 'positions')) {
    assert(object(value.positions), 'positions must be an object'); result.positions = {};
    for (const [name, config] of Object.entries(value.positions)) { validatePortName(name, 'position name'); result.positions[name] = position(config, `positions.${name}`); }
  }
  if (own(value, 'entry')) { validatePortName(value.entry, 'entry'); result.entry = value.entry; }
  if (own(value, 'uses')) {
    assert(object(value.uses), 'uses must be an object'); result.uses = {};
    for (const [alias, use] of Object.entries(value.uses)) {
      validatePortName(alias, 'uses alias'); checkKeys(use, ['module', 'bindings'], `uses.${alias}`);
      assert(object(use.bindings ?? {}), `uses.${alias}.bindings must be an object`);
      for (const name of Object.keys(use.bindings ?? {})) validatePortName(name, 'binding name');
      result.uses[alias] = { module: normalizeExactRef(use.module, `uses.${alias}.module`), bindings: use.bindings ?? {} };
    }
  }
  if (own(value, 'wiring')) {
    assert(Array.isArray(value.wiring), 'wiring must be an array'); const targets = new Set();
    result.wiring = value.wiring.map((edge, index) => {
      checkKeys(edge, ['from', 'to'], `wiring[${index}]`);
      for (const side of ['from', 'to']) {
        checkKeys(edge[side], ['instance', 'port'], `wiring.${side}`);
        if (edge[side].instance !== '$') validatePortName(edge[side].instance, 'wiring instance');
        validatePortName(edge[side].port, 'wiring port');
      }
      const target = `${edge.to.instance}/${edge.to.port}`; assert(!targets.has(target), `duplicate wiring destination ${target}`); targets.add(target);
      return edge;
    });
  }
  if (own(value, 'limits')) { limits(value.limits); result.limits = value.limits; }
  if (own(value, 'tools')) {
    assert(object(value.tools), 'tools must be an object');
    result.tools = normalizeModuleTools(value.tools);
  }
  return result;
}

function normalizeModuleTools(tools) {
  for (const [name, declaration] of Object.entries(tools)) {
    validatePortName(name, 'tool name');
    assert(object(declaration), `tools.${name} must be a data-only declaration object`);
    if (declaration.source === 'library' || own(declaration, 'ref')) {
      checkKeys(declaration, ['source', 'ref'], `tools.${name}`);
      assert(declaration.source === 'library', `Unknown source at tools.${name}`);
      assert(/^[A-Za-z_][A-Za-z0-9_-]{0,35}$/.test(name), 'Invalid package tool name');
      declaration.ref = normalizeExactRef(declaration.ref, `tools.${name}.ref`);
    }
  }
  return tools;
}

function parallelRead(value) {
  checkKeys(value, ['objective'], 'parallelRead');
  const objective = text(value.objective, 'parallelRead.objective').trim();
  assert(objective && objective.length <= 1024, 'parallelRead requires a neutral objective of 1–1024 characters');
  return { objective };
}

/** Definition normalization is intentionally independent of libraries and runtime. */
export function normalizeModuleSpec(input) {
  const value = clone(input);
  checkKeys(value, [...identityKeys, 'interface', 'positions', 'entry', 'uses', 'wiring', 'limits', 'tools', 'extends', 'parallelRead'], 'ModuleSpec');
  if (value.extends != null) return inheritedModule(value);
  const result = identity(value, MODULE_FORMAT);
  if (own(value, 'parallelRead')) result.parallelRead = parallelRead(value.parallelRead);
  checkKeys(value.interface ?? {}, ['inputs', 'outputs'], 'interface');
  result.interface = { inputs: normalizePorts(value.interface?.inputs ?? {}, 'interface.inputs'), outputs: normalizePorts(value.interface?.outputs ?? {}, 'interface.outputs') };
  assert(object(value.positions) && Object.keys(value.positions).length > 0, 'positions must be a nonempty object');
  result.positions = {};
  for (const [name, config] of Object.entries(value.positions)) {
    validatePortName(name, 'position name');
    result.positions[name] = position(config, `positions.${name}`);
    for (const [key, ports] of [['consumes', result.interface.inputs], ['produces', result.interface.outputs]]) {
      for (const port of result.positions[name][key]) assert(own(ports, port), `positions.${name}.${key}: unknown interface port ${port}`);
    }
  }
  assert(typeof value.entry === 'string' && own(result.positions, value.entry), 'entry must name a declared position');
  const entryRole = result.positions[value.entry].role;
  assert(entryRole === undefined || isEntryRole(entryRole), 'entry must be Supervisor, Coordinator or Agent');
  result.entry = value.entry;
  result.uses = {};
  assert(object(value.uses ?? {}), 'uses must be an object');
  for (const [alias, use] of Object.entries(value.uses ?? {})) {
    validatePortName(alias, 'uses alias');
    checkKeys(use, ['module', 'bindings'], `uses.${alias}`);
    assert(object(use.bindings ?? {}), `uses.${alias}.bindings must be an object`);
    result.uses[alias] = { module: normalizeExactRef(use.module, `uses.${alias}.module`), bindings: use.bindings ?? {} };
    for (const name of Object.keys(result.uses[alias].bindings)) validatePortName(name, `uses.${alias}.bindings name`);
  }
  assert(Array.isArray(value.wiring ?? []), 'wiring must be an array');
  const destinations = new Set();
  result.wiring = (value.wiring ?? []).map((edge, index) => {
    const label = `wiring[${index}]`;
    checkKeys(edge, ['from', 'to'], label);
    const normalized = {};
    for (const side of ['from', 'to']) {
      const endpoint = edge[side];
      checkKeys(endpoint, ['instance', 'port'], `${label}.${side}`);
      assert(endpoint.instance === '$' || (typeof endpoint.instance === 'string' && own(result.uses, endpoint.instance)), `${label}.${side}: unknown instance`);
      validatePortName(endpoint.port, `${label}.${side}.port`);
      if (endpoint.instance === '$') assert(own(result.interface[side === 'from' ? 'inputs' : 'outputs'], endpoint.port), `${label}.${side}: unknown parent port ${endpoint.port}`);
      normalized[side] = { instance: endpoint.instance, port: endpoint.port };
    }
    const destination = `${normalized.to.instance}/${normalized.to.port}`;
    assert(!destinations.has(destination), `${label}: duplicate wiring destination ${destination}`);
    destinations.add(destination);
    return normalized;
  });
  result.limits = limits(value.limits);
  assert(object(value.tools ?? {}), 'tools must be an object of data-only implementation declarations');
  result.tools = normalizeModuleTools(value.tools ?? {});
  return result;
}

export function parseModuleSpec(input) {
  return normalizeModuleSpec(typeof input === 'string' ? JSON.parse(input) : input);
}

/** Small native definition for callers that need a supervised-team starting point. */
export function createSupervisedModuleSpec({ id = 'supervised-team', title, context = '', tools = { allow: [], deny: [] } } = {}) {
  return normalizeModuleSpec({ format: MODULE_FORMAT, version: SPEC_VERSION, id, ...(title === undefined ? {} : { title }), positions: {
    supervisor: { role: ROLE.Supervisor, context }, reviewer: { role: ROLE.Reviewer }, provisioner: { role: ROLE.Provisioner }, worker: { role: ROLE.Agent, tools },
  }, entry: 'supervisor' });
}

/** Authoring template only. Normalization, compilation and restoration never
 * add grants to an explicit allow-list, including an intentionally empty one. */
export function createFileEditingModuleSpec({ tools = { allow: [...FILE_EDITING_TOOLS], deny: [] }, ...options } = {}) {
  return createSupervisedModuleSpec({ ...options, tools });
}
