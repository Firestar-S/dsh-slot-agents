import { clone } from '../store/canonical.js';
import { normalizeModuleSpec } from './spec.js';
import { matchPortTypes } from './ports.js';

const own = (value, key) => Object.hasOwn(value, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const assert = (condition, message) => { if (!condition) throw new TypeError(message); };

/**
 * Advisory wiring suggestions for a module whose child definitions are already
 * resolved but whose wiring may still be incomplete. Compilation stays strict:
 * this helper never mutates a definition, never dispatches, and never treats a
 * type match as consent. The caller must turn a suggestion into an explicit
 * draft, and a human approves the publication. Ambiguous candidates are always
 * reported instead of guessed.
 */
export function suggestWiring(input) {
  assert(object(input) && object(input.module) && object(input.children), 'suggestWiring requires {module, children}');
  const module = normalizeModuleSpec(clone(input.module)), children = {};
  for (const [alias, child] of Object.entries(clone(input.children))) children[alias] = normalizeModuleSpec(child);
  for (const alias of Object.keys(module.uses)) assert(own(children, alias), `Missing resolved child ${alias}`);
  for (const alias of Object.keys(children)) assert(own(module.uses, alias), `Unexpected child ${alias}`);
  for (const [alias, use] of Object.entries(module.uses)) assert(children[alias].id === use.module.id, `Child ${alias} identity mismatch`);

  const wired = new Set(module.wiring.map(edge => `${edge.to.instance}/${edge.to.port}`));
  const suggestions = [], ambiguous = [], uncovered = [];
  for (const [alias, child] of Object.entries(children)) {
    for (const [port, declared] of Object.entries(child.interface.inputs)) {
      if (wired.has(`${alias}/${port}`)) continue;
      if (own(module.uses[alias].bindings, port) || own(declared, 'default')) continue;
      const producers = [];
      for (const [name, boundary] of Object.entries(module.interface.inputs)) {
        // An instance-bound input is capability fixed at instantiation; the
        // compiler accepts only a parent instance-bound source. A call-bound
        // boundary can never satisfy it, so do not suggest an invalid edge.
        if (declared.binding === 'instance' && boundary.binding !== 'instance') continue;
        const check = matchPortTypes(boundary, declared);
        if (check.status !== 'incompatible') producers.push({ from: { instance: '$', port: name }, status: check.status, reasons: check.reasons });
      }
      if (declared.binding !== 'instance') {
        for (const [other, sibling] of Object.entries(children)) {
          if (other === alias) continue;
          for (const [name, output] of Object.entries(sibling.interface.outputs)) {
            const check = matchPortTypes(output, declared);
            if (check.status !== 'incompatible') producers.push({ from: { instance: other, port: name }, status: check.status, reasons: check.reasons });
          }
        }
      }
      const exact = producers.filter(item => item.status === 'compatible');
      const target = { instance: alias, port };
      if (exact.length === 1) suggestions.push({ from: exact[0].from, to: target, status: exact[0].status,
        reason: exact[0].reasons.join('; '),
        note: 'Unique candidate. Applying requires an explicit module draft and human publication; this suggestion authorizes nothing.' });
      else if (exact.length > 1 || producers.length) ambiguous.push({ to: target,
        candidates: producers.map(item => ({ from: item.from, status: item.status, reasons: item.reasons })),
        reason: exact.length > 1 ? 'Multiple compatible producers; choose explicitly instead of accepting a guess.'
          : 'No statically proven compatible producer; choose explicitly instead of accepting an unproven candidate.' });
      else if (declared.required) uncovered.push({ to: target, reason: 'No compatible producer at the parent boundary or among siblings.' });
    }
  }
  return { format: 'slot-agents/wiring-suggestions', version: 1, module: module.id, suggestions, ambiguous, uncovered,
    note: 'Suggestions are read-only evidence. Unwired required ports still block compilation and a ready composition.' };
}
