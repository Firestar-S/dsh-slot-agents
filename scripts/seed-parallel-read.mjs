#!/usr/bin/env node
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AssetLibrary } from '../src/module/assets.js';
import { compileModule } from '../src/module/compiler.js';
import { preflightModule } from '../src/module/preflight.js';
import { normalizeModuleSpec } from '../src/module/spec.js';
import { canonical, sha256 } from '../src/store/canonical.js';

const exact = ({ id, revision, hash }) => ({ id, revision, hash });
const text = () => ({ type: 'string', required: true });
const objective = '请独立阅读材料，引用一句原文，说明你注意到了什么，以及哪些地方还不能确定。只依据所给文字，不猜测作者意图。';

export function readerSpec() {
  return normalizeModuleSpec({
    format: 'slot-agents/module', version: 1, id: 'parallel-read-reader', title: '独立首读',
    description: '只阅读本次提供的文字，返回有原文依据的观察。', entry: 'reader',
    interface: { inputs: { material: text() }, outputs: { observation: text() } },
    positions: { reader: { role: 'Agent', consumes: ['material'], produces: ['observation'],
      tools: { allow: [], deny: [] }, outputs: { observation: text() } } },
    // The instance has a resident seat; explicit reading needs a fresh one.
    limits: { maxAgents: 2, maxSubordinates: 2 },
  });
}

export function pairSpec(readerRef) {
  return normalizeModuleSpec({
    format: 'slot-agents/module', version: 1, id: 'parallel-read', title: '双人独立首读',
    description: '两位读者分别阅读同一段文字，主管对照已验收的两份观察。', entry: 'supervisor',
    parallelRead: { objective },
    interface: { inputs: { material: text() }, outputs: { comparison: text() } },
    positions: {
      supervisor: { role: 'Supervisor', consumes: ['material'], produces: ['comparison'], outputs: { comparison: text() },
        context: '核对两份 observation 原件。两份均验收后，只比较有依据的事实、疑问和分歧；没有实质差异时明确说一致。区分读者直接引文、概述与材料原文，不要把概述说成引文，不必重复原件。' },
      reviewer: { role: 'Reviewer', reviewCriteria: '最终复核时对照 childCallResults 中的两份原件，检查归属、引文范围和差异有无原件支持。允许两份结论相同。' }, provisioner: { role: 'Provisioner' },
    },
    limits: { reviewMode: 'gated', delegateSupervisor: true, maxActiveChildCalls: 2 },
    uses: { left: { module: exact(readerRef) }, right: { module: exact(readerRef) } },
    wiring: ['left', 'right'].map(instance => ({ from: { instance: '$', port: 'material' }, to: { instance, port: 'material' } })),
  });
}

// Refuse to upgrade a user's module or reuse a package carrying extra files.
async function existing(library, body) {
  let head;
  try { head = await library.latest('modules', body.id); }
  catch (error) { if (error.code === 'PACKAGE_NOT_FOUND') return null; throw error; }
  const entry = await library.resolve('modules', exact(head), { withAttachments: true });
  if (entry.attachments.size || canonical(entry.body) !== canonical(body)) {
    throw new Error(`Module conflict: ${body.id} already exists with different contents`);
  }
  return head;
}

export async function seedParallelRead({ destinationLibrary, apply = false } = {}) {
  if (typeof destinationLibrary !== 'string' || !destinationLibrary.trim()) throw new TypeError('Explicit destinationLibrary is required (--destination-library)');
  if (typeof apply !== 'boolean') throw new TypeError('apply must be boolean');
  const destination = resolve(destinationLibrary);
  const library = new AssetLibrary({ workspace: dirname(destination), root: destination });
  const reader = readerSpec();
  const priorReader = await existing(library, reader);
  // Package digests include publication time. This in-memory pin is only for
  // checking the prospective graph; never publish or display it as a real ref.
  const preview = pairSpec(priorReader ?? { id: reader.id, revision: 1, hash: sha256(reader) });
  const priorPair = await existing(library, preview);
  if (priorPair && !priorReader) throw new Error('Module conflict: parallel-read has no matching reader');
  const compiled = await compileModule(preview, { resolveModule: () => reader });
  preflightModule(compiled);

  const planned = [reader, preview].map(({ id }) => ({ kind: 'modules', id }));
  const published = [];
  if (apply) {
    const leaf = priorReader ?? await library.put('modules', reader, { expectedHead: null });
    const parent = priorPair ?? await library.put('modules', pairSpec(leaf), { expectedHead: null });
    await library.compile(exact(parent));
    for (const entry of [leaf, parent]) published.push({ kind: 'modules', ...exact(entry), packageRoot: entry.packageRoot });
  }
  return { apply, destinationLibrary: destination, complete: true, planned, published,
    example: { objective: '对照两位读者的首读观察，说明共同点和差异。',
      inputs: { material: '窗台上放着一张折好的纸。风吹过，纸的一角轻轻抬起，又落了下去。' }, readOnly: true } };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    let destinationLibrary, apply = false;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--apply' && !apply) apply = true;
      else if (args[i] === '--destination-library' && destinationLibrary === undefined && args[i + 1] && !args[i + 1].startsWith('--')) destinationLibrary = args[++i];
      else throw new Error(`Unknown, duplicate or incomplete argument: ${args[i]}`);
    }
    console.log(JSON.stringify(await seedParallelRead({ destinationLibrary, apply }), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
