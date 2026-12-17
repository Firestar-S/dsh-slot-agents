import { canonical, clone } from '../store/canonical.js';

const own = (value, key) => Object.hasOwn(value, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const builtinTypes = new Set(['string', 'integer', 'number', 'boolean', 'enum', 'object', 'array', 'document', 'skill', 'artifact', 'agent', 'module', 'opaque']);
const referenceTypes = new Set(['document', 'skill', 'artifact', 'module']);
const discoveryKinds = new Set(['skills', 'modules', 'documents', 'artifacts']);
const isDiscoverySourceCard = value => object(value) && discoveryKinds.has(value.kind) && own(value, 'ref');
const namePattern = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
const unsafeNames = new Set(['__proto__', 'prototype', 'constructor']);
const assert = (condition, message) => { if (!condition) throw new TypeError(message); };
const keys = (value, allowed, label) => {
  assert(object(value), `${label} must be an object`);
  for (const key of Object.keys(value)) assert(allowed.includes(key), `${label}: unknown field ${key}`);
};
const equal = (a, b) => canonical(a) === canonical(b);
const schemaTypes = new Set(['null', 'string', 'integer', 'number', 'boolean', 'object', 'array']);

// Deliberately bounded JSON Schema subset: no $ref, code, formats or plugins.
function checkSchema(schema, label, depth = 0, budget = { nodes: 0 }) {
  assert(depth <= 32 && ++budget.nodes <= 1000, `${label}: schema exceeds complexity limit`);
  keys(schema, ['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'minimum', 'maximum', 'minItems', 'maxItems'], label);
  if (own(schema, 'type')) assert(schemaTypes.has(schema.type), `${label}.type is unsupported`);
  if (own(schema, 'enum')) assert(Array.isArray(schema.enum) && schema.enum.length > 0, `${label}.enum must be nonempty`);
  if (own(schema, 'required')) assert(Array.isArray(schema.required) && schema.required.every(name => typeof name === 'string') && new Set(schema.required).size === schema.required.length, `${label}.required must contain unique strings`);
  if (own(schema, 'additionalProperties')) assert(typeof schema.additionalProperties === 'boolean', `${label}.additionalProperties must be boolean`);
  for (const key of ['minimum', 'maximum']) if (own(schema, key)) assert(typeof schema[key] === 'number' && Number.isFinite(schema[key]), `${label}.${key} must be finite`);
  for (const key of ['minItems', 'maxItems']) if (own(schema, key)) assert(Number.isSafeInteger(schema[key]) && schema[key] >= 0, `${label}.${key} must be a nonnegative integer`);
  assert(schema.minimum === undefined || schema.maximum === undefined || schema.minimum <= schema.maximum, `${label}: invalid numeric range`);
  assert(schema.minItems === undefined || schema.maxItems === undefined || schema.minItems <= schema.maxItems, `${label}: invalid array range`);
  if (own(schema, 'properties')) {
    assert(object(schema.properties), `${label}.properties must be an object`);
    for (const [name, child] of Object.entries(schema.properties)) checkSchema(child, `${label}.properties.${name}`, depth + 1, budget);
  }
  if (own(schema, 'items')) checkSchema(schema.items, `${label}.items`, depth + 1, budget);
}

function checkSchemaValue(schema, value, label, depth = 0, budget = { nodes: 0 }) {
  assert(depth <= 64 && ++budget.nodes <= 10000, `${label}: value exceeds schema complexity limit`);
  if (schema.type) {
    const valid = schema.type === 'null' ? value === null : schema.type === 'array' ? Array.isArray(value) : schema.type === 'object' ? object(value) : schema.type === 'integer' ? Number.isSafeInteger(value) : typeof value === schema.type;
    assert(valid, `${label}: schema type ${schema.type} mismatch`);
  }
  if (schema.enum) assert(schema.enum.some(item => equal(item, value)), `${label}: schema enum mismatch`);
  if (typeof value === 'number') {
    if (schema.minimum !== undefined) assert(value >= schema.minimum, `${label}: schema minimum violation`);
    if (schema.maximum !== undefined) assert(value <= schema.maximum, `${label}: schema maximum violation`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined) assert(value.length >= schema.minItems, `${label}: schema minItems violation`);
    if (schema.maxItems !== undefined) assert(value.length <= schema.maxItems, `${label}: schema maxItems violation`);
    if (schema.items) for (const [index, item] of value.entries()) checkSchemaValue(schema.items, item, `${label}[${index}]`, depth + 1, budget);
  }
  if (object(value)) {
    for (const name of schema.required ?? []) assert(own(value, name), `${label}: schema missing required property ${name}`);
    for (const [name, item] of Object.entries(value)) {
      if (schema.properties && own(schema.properties, name)) checkSchemaValue(schema.properties[name], item, `${label}.${name}`, depth + 1, budget);
      else assert(schema.additionalProperties !== false, `${label}: schema unknown property ${name}`);
    }
  }
}

export function validatePortName(name, label = 'port name') {
  assert(typeof name === 'string' && namePattern.test(name) && !unsafeNames.has(name), `${label} is invalid`);
  return name;
}

/** Catalog identity, never an active/latest selector or a path to load. */
export function normalizeExactRef(value, label = 'reference') {
  value = clone(value);
  keys(value, ['id', 'revision', 'hash'], label);
  assert(typeof value.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value.id) && !unsafeNames.has(value.id), `${label}.id must be a safe id`);
  assert(Number.isSafeInteger(value.revision) && value.revision > 0, `${label}.revision must be a positive integer exact revision (received ${typeof value.revision}: ${String(value.revision)})`);
  assert(typeof value.hash === 'string' && /^[a-f0-9]{64}$/.test(value.hash), `${label}.hash must be a lowercase sha256 hash`);
  return { id: value.id, revision: value.revision, hash: value.hash };
}

/** Normalize only the declared, data-only port contract. No expression syntax exists. */
export function normalizePort(value, label = 'port') {
  value = clone(value);
  keys(value, ['type', 'description', 'required', 'default', 'enum', 'minimum', 'maximum', 'schema', 'semantics', 'binding'], label);
  const type = value.type === 'text' ? 'string' : value.type;
  assert(typeof type === 'string' && (builtinTypes.has(type) || /^[A-Za-z][A-Za-z0-9_.-]*:[A-Za-z0-9][A-Za-z0-9_.:/-]*$/.test(type)), `${label}.type is unsupported (nominal types must be namespaced)`);
  assert(value.description === undefined || typeof value.description === 'string', `${label}.description must be a string`);
  assert(value.required === undefined || typeof value.required === 'boolean', `${label}.required must be boolean`);
  const binding = value.binding ?? 'call';
  assert(['instance', 'call'].includes(binding), `${label}.binding must be instance or call`);
  const port = { type, description: value.description ?? '', required: value.required ?? false, binding };
  if (own(value, 'enum')) {
    assert(Array.isArray(value.enum) && value.enum.length > 0, `${label}.enum must be nonempty`);
    assert(new Set(value.enum.map(item => canonical(item))).size === value.enum.length, `${label}.enum has duplicates`);
    port.enum = value.enum;
  }
  assert(type !== 'enum' || own(port, 'enum'), `${label}: enum type requires enum values`);
  for (const key of ['minimum', 'maximum']) if (own(value, key)) {
    assert(['integer', 'number'].includes(type) && typeof value[key] === 'number' && Number.isFinite(value[key]), `${label}.${key} requires a numeric port and finite number`);
    port[key] = value[key];
  }
  assert(port.minimum === undefined || port.maximum === undefined || port.minimum <= port.maximum, `${label}: minimum exceeds maximum`);
  if (own(value, 'schema')) { checkSchema(value.schema, `${label}.schema`); port.schema = value.schema; }
  if (own(value, 'semantics')) { assert(typeof value.semantics === 'string' && value.semantics.trim(), `${label}.semantics must be a nonempty string`); port.semantics = value.semantics; }
  if (own(value, 'default')) {
    // Keep the declaration's representation, but reject invalid defaults eagerly.
    normalizeBinding(port, value.default, `${label}.default`);
    port.default = value.default;
  }
  if (port.enum && type !== 'enum') for (const item of port.enum) {
    validatePortValue({ ...port, enum: undefined }, item, `${label}.enum value`);
  }
  return port;
}

export function normalizePorts(value = {}, label = 'ports') {
  value = clone(value);
  assert(object(value), `${label} must be an object`);
  const result = {};
  for (const [name, port] of Object.entries(value)) {
    validatePortName(name, `${label} name`);
    result[name] = normalizePort(port, `${label}.${name}`);
  }
  return result;
}

/** Check inline data against scalar constraints and the bounded schema subset. */
export function validatePortValue(port, value, label = 'value') {
  value = clone(value);
  const type = port.type === 'text' ? 'string' : port.type;
  let valid;
  switch (type) {
    case 'string': valid = typeof value === 'string'; break;
    case 'integer': valid = Number.isSafeInteger(value); break;
    case 'number': valid = typeof value === 'number' && Number.isFinite(value); break;
    case 'boolean': valid = typeof value === 'boolean'; break;
    case 'object': valid = object(value); break;
    case 'array': valid = Array.isArray(value); break;
    case 'enum': valid = true; break;
    case 'document': valid = typeof value === 'string' || object(value); break;
    case 'skill': case 'artifact': case 'agent': case 'module': valid = object(value); break;
    case 'opaque': valid = true; break;
    default: valid = typeof type === 'string' && type.includes(':');
  }
  assert(valid, `${label} does not match type ${type}`);
  if (port.enum) assert(port.enum.some(item => equal(item, value)), `${label} is not an allowed enum value`);
  if (typeof value === 'number') {
    if (port.minimum !== undefined) assert(value >= port.minimum, `${label} is below minimum`);
    if (port.maximum !== undefined) assert(value <= port.maximum, `${label} is above maximum`);
  }
  if (port.schema) {
    checkSchema(port.schema, `${label}.schema`);
    checkSchemaValue(port.schema, value, label);
  }
  return value;
}

/** Values are discriminated independently of their input name or authority. */
export function normalizeBinding(port, value, label = 'binding') {
  value = clone(value);
  // Discovery results (Clerk/list_modules cards) are not binding values. A card
  // such as {kind:"skills", ref:{...}} must be reduced to its exact ref; silently
  // accepting it as inline data would create an instance without the skill tool.
  if (referenceTypes.has(port.type) && isDiscoverySourceCard(value)) {
    const ref = value.ref;
    const hint = object(ref) && typeof ref.id === 'string' && Number.isSafeInteger(ref.revision) && typeof ref.hash === 'string'
      ? ` Use ${JSON.stringify({ id: ref.id, revision: ref.revision, hash: ref.hash })} directly.`
      : ' Use an exact {id, revision, hash} reference.';
    assert(false, `${label}: ${port.type} input must be an exact reference {id, revision, hash}, not a discovery source card {kind:"${value.kind}", ref}.${hint}`);
  }
  if (object(value) && own(value, 'kind') && ['inline', 'reference', 'handle'].includes(value.kind)) {
    if (value.kind === 'inline') {
      keys(value, ['kind', 'value'], label);
      assert(own(value, 'value'), `${label}.value is required`);
      if (referenceTypes.has(port.type) && isDiscoverySourceCard(value.value)) {
        assert(false, `${label}: ${port.type} input must be an exact reference {id, revision, hash}, not a wrapped discovery source card`);
      }
      return { kind: 'inline', value: validatePortValue(port, value.value, label) };
    }
    if (value.kind === 'reference') {
      keys(value, ['kind', 'ref'], label);
      assert(referenceTypes.has(port.type) || port.type === 'opaque' || port.type.includes(':'), `${label}: reference not allowed for ${port.type}`);
      return { kind: 'reference', ref: normalizeExactRef(value.ref, `${label}.ref`) };
    }
    keys(value, ['kind', 'handle'], label);
    assert(['agent', 'module', 'opaque'].includes(port.type) || port.type.includes(':'), `${label}: handle not allowed for ${port.type}`);
    assert(typeof value.handle === 'string' && value.handle.trim(), `${label}.handle must be nonempty`);
    return { kind: 'handle', handle: value.handle };
  }
  if (referenceTypes.has(port.type) && object(value) && ['id', 'revision', 'hash'].some(key => own(value, key))) {
    return { kind: 'reference', ref: normalizeExactRef(value, label) };
  }
  return { kind: 'inline', value: validatePortValue(port, value, label) };
}

/**
 * Normalize an input set. `binding` selects the lifecycle phase; omitted means
 * both phases (useful for complete static bindings). Call results include the
 * immutable instance bindings; a call can never provide those keys itself.
 */
export function normalizeBindings(ports, values = {}, options = {}) {
  ports = normalizePorts(ports);
  values = clone(values);
  assert(object(values), 'bindings must be an object');
  const phase = options.binding;
  assert(phase === undefined || ['instance', 'call'].includes(phase), 'binding phase must be instance or call');
  const inherited = clone(options.instanceBindings ?? {});
  assert(object(inherited), 'instanceBindings must be an object');
  const result = {};
  for (const [name, value] of Object.entries(inherited)) {
    assert(own(ports, name) && ports[name].binding === 'instance', `invalid instance binding ${name}`);
    result[name] = normalizeBinding(ports[name], value, `instanceBindings.${name}`);
  }
  for (const name of Object.keys(values)) {
    assert(own(ports, name), `unknown input port ${name}`);
    assert(!phase || ports[name].binding === phase, `input ${name} is ${ports[name].binding}-bound, not ${phase}-bound`);
    assert(!own(result, name), `cannot replace instance binding ${name}`);
    result[name] = normalizeBinding(ports[name], values[name], `bindings.${name}`);
  }
  for (const [name, port] of Object.entries(ports)) {
    if (own(result, name)) continue;
    // Instance defaults/required checks belong to instantiation, never a call.
    if (phase && port.binding !== phase) {
      if (phase === 'call' && port.binding === 'instance' && port.required) assert(false, `missing required instance input ${name}`);
      continue;
    }
    if (own(port, 'default')) result[name] = normalizeBinding(port, port.default, `bindings.${name}`);
    else if (port.required && !options.partial) assert(false, `missing required input ${name}`);
  }
  return result;
}

/**
 * Normalize a submission (`outputs`) against the ports the receiving position
 * declares. A single-port position is forgiving: the caller may return the value
 * itself instead of wrapping it under the port name. Multi-port positions stay
 * strict, and every rejection lists the allowed ports so the model can fix the
 * payload instead of guessing.
 */
export function normalizeOutputs(ports, values = {}) {
  ports = normalizePorts(ports);
  const declared = Object.keys(ports);
  if (!declared.length) return normalizeBindings(ports, values);
  if (!object(values)) {
    throw new Error(`outputs must be an object keyed by the declared output port(s): ${declared.join(', ')}`);
  }
  const hasPort = declared.length === 1 && own(values, declared[0]);
  const unknown = Object.keys(values).filter(name => !own(ports, name));
  if (declared.length === 1 && !hasPort && Object.keys(values).length) {
    return normalizeBindings(ports, { [declared[0]]: values });
  }
  try {
    return normalizeBindings(ports, values);
  } catch (error) {
    // A payload that only uses declared ports failed on its value, not its
    // shape: keep the precise type error instead of blaming the field names.
    if (!unknown.length) throw error;
    const example = JSON.stringify({ outputs: Object.fromEntries(declared.map(name => [name, {}])) });
    const summaryHint = unknown.includes('summary')
      ? ' "summary" is a top-level submit_result field; do not put it inside outputs.' : '';
    throw new Error(`outputs must use the declared output port(s): ${declared.join(', ')}; received: ${Object.keys(values).join(', ')}. Example: ${example}${summaryHint}`);
  }
}

/** Directional producer -> consumer check; unknown is not authorization. */
export function matchPortTypes(source, target) {
  source = normalizePort(source, 'source'); target = normalizePort(target, 'target');
  const result = (status, reason) => ({ status, reasons: [reason] });
  if (source.type === 'opaque' || target.type === 'opaque') return result('unknown', 'opaque values have no statically known shape');
  if (source.semantics !== target.semantics && (source.semantics || target.semantics)) return result('unknown', 'semantic contracts differ or are unspecified');
  if (source.type !== target.type && !(source.type === 'integer' && target.type === 'number')) {
    if (source.type === 'enum' && source.enum.every(value => {
      try { validatePortValue(target, value); return true; } catch { return false; }
    })) return result('compatible', 'all source enum values satisfy the target scalar contract');
    return result('incompatible', `type ${source.type} cannot supply ${target.type}`);
  }
  if (target.enum && (!source.enum || source.enum.some(item => !target.enum.some(other => equal(item, other))))) return result('incompatible', 'source is not restricted to the target enum');
  if (target.minimum !== undefined && (source.minimum === undefined || source.minimum < target.minimum)) return result('incompatible', 'source may be below target minimum');
  if (target.maximum !== undefined && (source.maximum === undefined || source.maximum > target.maximum)) return result('incompatible', 'source may exceed target maximum');
  if ((source.schema || target.schema) && !equal(source.schema ?? {}, target.schema ?? {})) return result('unknown', 'schema implication is not statically proven');
  return result('compatible', 'declared type and constraints are compatible');
}
