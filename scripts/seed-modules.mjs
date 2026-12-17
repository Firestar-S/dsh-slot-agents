#!/usr/bin/env node
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AssetLibrary, normalizeDocumentSpec, normalizeSkillSpec } from '../src/module/assets.js';
import { createSupervisedModuleSpec, normalizeModuleSpec } from '../src/module/spec.js';
import { clone, sha256 } from '../src/store/canonical.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
const resultSchema = {
  type: 'object', required: ['verdict', 'errors', 'evidence'], additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail', 'error'] },
    errors: { type: 'array', items: { type: 'object', required: ['code', 'message', 'line'], additionalProperties: false,
      properties: { code: { type: 'string' }, message: { type: 'string' }, line: { type: 'integer', minimum: 1 } } } },
    evidence: { type: 'object', required: ['mode', 'lineCount', 'sum32', 'actual', 'expected', 'readOnly'], additionalProperties: false,
      properties: { mode: { type: 'string', enum: ['sum', 'inverse-sum'] }, lineCount: { type: 'integer', minimum: 0 }, sum32: {}, actual: {}, expected: {}, readOnly: { type: 'boolean' } } },
  },
};

// This pure function is serialized into each independent package. It deliberately
// has no imports from this checkout, legacy skill code, or generic runtime.
function checkText(text, mode) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const evidence = { mode, lineCount: lines.length, sum32: null, actual: null, expected: null, readOnly: true };
  const result = (verdict, code, message, line) => ({ verdict, errors: code ? [{ code, message, line }] : [], evidence });
  if (lines.length !== 5) return result('fail', 'FAIL_SHAPE', `Expected exactly 5 lines, received ${lines.length}`, lines.length > 5 ? 6 : lines.length + 1);
  for (let i = 0; i < lines.length; i++) {
    if (!/^[0-9A-Fa-f]{8}$/.test(lines[i])) return result('error', 'ERROR_LINE_FORMAT', `Line ${i + 1} must contain exactly 8 hexadecimal digits without a 0x prefix`, i + 1);
  }
  const values = lines.map(line => BigInt(`0x${line}`));
  const sum = values.slice(0, 4).reduce((total, value) => (total + value) & 0xFFFFFFFFn, 0n);
  const expected = mode === 'sum' ? sum : (~sum) & 0xFFFFFFFFn;
  const hex = value => `0x${value.toString(16).toUpperCase().padStart(8, '0')}`;
  evidence.sum32 = hex(sum); evidence.actual = hex(values[4]); evidence.expected = hex(expected);
  return values[4] === expected ? result('pass') : result('fail', mode === 'sum' ? 'FAIL_SUM' : 'FAIL_INVERSE', `Stored value ${evidence.actual} does not match ${evidence.expected}`, 5);
}
function source(mode) {
  return `${checkText.toString()}\nlet input = '';\nfor await (const chunk of process.stdin) input += chunk;\nconst args = JSON.parse(input);\nif (!args || typeof args.text !== 'string' || Object.keys(args).some(key => key !== 'text')) throw new Error('Expected JSON object with text only');\nprocess.stdout.write(JSON.stringify(checkText(args.text, ${JSON.stringify(mode)})) + '\\n');\n`;
}

/** Deterministic authored examples; no package writes or tool execution. */
export function nativeSeedDefinitions() {
  const skills = [['sum-check', 'sum'], ['sum-inverse-check', 'inverse-sum']].map(([id, mode]) => ({
    kind: 'skills',
    body: normalizeSkillSpec({ format: 'slot-agents/skill', version: 1, id, title: mode === 'sum' ? 'Unsigned 32-bit sum check' : 'Unsigned 32-bit inverse-sum check',
      description: 'Read-only five-line hexadecimal checker, transported as JSON stdin/stdout.', tags: ['validation', 'u32', mode],
      context: `Check exactly five lines containing eight hexadecimal digits each, with LF or CRLF and one optional trailing newline. The fifth value must equal ${mode === 'sum' ? 'the sum of the first four values modulo 2^32' : 'the bitwise inverse of the sum of the first four values modulo 2^32'}. Wrong line count is fail; malformed hex is error. Call the provided check tool with inline text and return its actual verdict, errors and evidence. Do not calculate or invent a tool result. A skill provides no authority outside the approved assignment.`,
      tools: { check: { description: 'Check inline five-line hexadecimal text and return a structured verdict; no filesystem reads or writes.', entry: 'bin/check.mjs',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false }, outputSchema: resultSchema, timeoutMs: 5000 } } }),
    files: { 'bin/check.mjs': source(mode) },
  }));
  const inspector = normalizeModuleSpec({ format: 'slot-agents/module', version: 1, id: 'inspector', title: 'Read-only inspector',
    description: 'Reusable read-only single-Agent module; authority remains the reviewed assignment.', tags: ['inspection'],
    interface: { inputs: { scope: { type: 'string', required: true } }, outputs: { findings: { type: 'array', required: true, schema: { type: 'array', items: { type: 'string' } } } } },
    positions: { worker: { role: 'Agent', context: 'Inspect only the supplied scope. Cite actual observations and return structured findings. Do not modify files or start extra work.',
      tools: { allow: ['read', 'glob', 'grep'], deny: ['write', 'edit', 'bash'] }, consumes: ['scope'], produces: ['findings'],
      inputs: { scope: { type: 'string', required: true } }, outputs: { findings: { type: 'array', required: true, schema: { type: 'array', items: { type: 'string' } } } } } },
    entry: 'worker' });
  const deep = createSupervisedModuleSpec({ id: 'deep-team', title: 'Deep supervised team', context: 'Use child teams for independent subtasks when the objective requires them.', tools: { allow: [], deny: [] } });
  deep.description = 'Supervised team allowed to create and coordinate child teams within declared depth and seat limits.';
  deep.tags = ['general', 'supervised', 'delegation'];
  deep.limits = { delegateSupervisor: true, maxAgentDepth: 4, maxSubordinates: 8, maxAgents: 64 };
  deep.interface.outputs = { result: { type: 'object', required: true, description: 'Aggregated child-team outputs and evidence' } };
  deep.positions.supervisor.outputs = clone(deep.interface.outputs);
  deep.positions.supervisor.produces = ['result'];
  deep.positions.worker.outputs = clone(deep.interface.outputs);
  deep.positions.worker.produces = ['result'];
  const general = createSupervisedModuleSpec({ id: 'supervised-team', title: 'General supervised team', tools: { allow: ['read', 'glob', 'grep', 'write', 'edit', 'bash'], deny: [] } });
  general.description = 'Reusable supervised team with independent review and provisioning; each call has isolated results.';
  general.tags = ['general', 'supervised'];
  general.interface.outputs = { result: { type: 'object', required: true, description: 'Observed result and supporting evidence' } };
  general.positions.worker.outputs = clone(general.interface.outputs);
  general.positions.worker.produces = ['result'];
  general.positions.supervisor.produces = ['result'];
  // Port of the old "validate-with-loaded-skill" workflow: the skill owns the
  // algorithm, the Agent owns read-only enumeration and reading. No positional
  // CLI, no file paths passed to the skill, no runtime domain branch.
  const fileValidation = createSupervisedModuleSpec({ id: 'validate-with-loaded-skill', title: 'Validate files with a loaded skill',
    context: 'Validate every file under the given target with the exact bound validation skill. The Agent enumerates with glob (including hidden files and subdirectories), reads each file, and calls the skill tool once per file with that file text. Overall verdict priority is error > fail > pass: any enumeration/read/tool error means error; otherwise any fail means fail; only a non-empty fully-passing set is pass. Report per-file verdicts and keep total = pass + fail + error consistent with the enumerated set. Never sample, never modify the validated files, never invent a tool result.' });
  fileValidation.description = 'Reviewed file validation driven by an exact skill package; read-only enumeration and per-file checks.';
  fileValidation.tags = ['validation', 'skill', 'files'];
  fileValidation.interface.inputs = {
    validationSkill: { type: 'skill', required: true, binding: 'instance', description: 'Exact native skill package; it owns the checking algorithm and JSON-stdio tool' },
    target: { type: 'string', required: true, binding: 'call', description: 'Directory, file or glob to enumerate and validate; read-only' },
  };
  const perFile = { type: 'object', required: ['path', 'verdict'], additionalProperties: true,
    properties: { path: { type: 'string' }, verdict: { type: 'string', enum: ['pass', 'fail', 'error'] }, errorCode: { type: 'string' } } };
  fileValidation.interface.outputs = {
    verdict: { type: 'enum', enum: ['pass', 'fail', 'error'], required: true },
    files: { type: 'array', required: true, description: 'One entry per enumerated file', schema: { type: 'array', items: perFile } },
    errors: { type: 'array', required: true, schema: resultSchema.properties.errors },
    evidence: { type: 'object', required: true, schema: resultSchema.properties.evidence },
  };
  fileValidation.positions.worker.tools = { allow: ['read', 'glob'], deny: ['write', 'edit', 'bash'] };
  fileValidation.positions.worker.consumes = ['validationSkill', 'target'];
  fileValidation.positions.supervisor.consumes = ['target'];
  fileValidation.positions.worker.produces = ['verdict', 'files', 'errors', 'evidence'];
  fileValidation.positions.supervisor.produces = ['verdict', 'files', 'errors', 'evidence'];
  fileValidation.positions.worker.outputs = clone(fileValidation.interface.outputs);
  fileValidation.positions.worker.context = 'Use glob to enumerate the complete file set under target (hidden files and subdirectories included), read each file, then call the bound skill check tool with the exact file text. Aggregate results in the reported order error > fail > pass, list every file exactly once, and submit the structured outputs. Do not write, edit, run bash, or sample.';
  const brief = normalizeDocumentSpec({
    format: 'slot-agents/document', version: 1, id: 'slot-agents-test-brief', title: 'Slot Agents 测试简报',
    description: 'Document-QA test fixture with fixed, verifiable facts.', tags: ['test', 'brief', 'document-qa'],
    text: `# Slot Agents 测试简报

项目：slot-agents 0.6 回归测试
负责人：QA
截止时间：2026-12-05 18:00
参与角色：Coordinator、模块团队、Secretary、Clerk

三条关键结论：
1. 并发任务必须在同一个 Coordinator 下保持独立任务卡，不能互相覆盖。
2. 任务归档会触发实例组自动退役；继续使用需要恢复原项目组。
3. 模型没有资产发布权；模块草稿必须由人在工作台按 exact 指纹批准。

风险：Coordinator 上下文达到 50% 时会拒绝新的用户任务；应先归档已完成任务。
`,
  });
  const briefAlt = normalizeDocumentSpec({
    format: 'slot-agents/document', version: 1, id: 'slot-agents-test-brief-alt', title: 'Slot Agents 备用简报',
    description: 'Second document fixture for instance-binding isolation tests.', tags: ['test', 'brief', 'document-qa'],
    text: `# Slot Agents 备用简报

负责人：Backup QA
截止时间：2026-12-08 12:00
关键结论：这份备用文档只用于验证同一模块在不同文档绑定下的隔离。
`,
  });
  const documentQa = normalizeModuleSpec({
    format: 'slot-agents/module', version: 1, id: 'document-qa', title: 'Document Q&A team',
    description: 'Answer questions from one exact bound document; evidence-only, no external knowledge.',
    tags: ['document', 'qa', 'test'],
    interface: {
      inputs: {
        document: { type: 'document', binding: 'instance', required: true, description: 'Exact native document package to read' },
        question: { type: 'string', binding: 'call', required: true, description: 'Question answered only from the bound document' },
      },
      outputs: {
        answer: { type: 'string', binding: 'call', required: true },
        evidence: { type: 'array', binding: 'call', required: true, schema: { type: 'array', items: { type: 'string' } } },
        insufficient: { type: 'boolean', binding: 'call', required: true },
      },
    },
    positions: {
      supervisor: { role: 'Supervisor', consumes: ['document', 'question'], produces: ['answer', 'evidence', 'insufficient'],
        context: 'Use only the bound document text. Require the worker to quote exact evidence. If the document does not answer the question, set insufficient true and state that the document does not mention it. Never use outside knowledge or guess.' },
      reviewer: { role: 'Reviewer' },
      provisioner: { role: 'Provisioner' },
      worker: { role: 'Agent', consumes: ['document', 'question'], produces: ['answer', 'evidence', 'insufficient'],
        tools: { allow: [], deny: [] },
        context: 'Answer only from the provided document text. Put exact quoted sentences in evidence. If the answer is absent, set insufficient true, answer "文档未提及", and evidence []. Do not invent or use outside knowledge.' },
    },
    entry: 'supervisor',
    limits: { maxReviewRounds: 3, maxSubordinates: 1, maxAgents: 4 },
  });
  documentQa.positions.worker.outputs = clone(documentQa.interface.outputs);
  documentQa.positions.supervisor.outputs = clone(documentQa.interface.outputs);
  return [...skills,
    { kind: 'documents', body: brief, files: {} },
    { kind: 'documents', body: briefAlt, files: {} },
    { kind: 'modules', body: normalizeModuleSpec(inspector), files: {} },
    { kind: 'modules', body: normalizeModuleSpec(deep), files: {} },
    { kind: 'modules', body: normalizeModuleSpec(fileValidation), files: {} },
    { kind: 'modules', body: normalizeModuleSpec(general), files: {} },
    { kind: 'modules', body: documentQa, files: {} }];
}

/** Explicit immutable publication; dry-run is the default and never writes. */
export async function seedModules({ destinationLibrary, apply = false } = {}) {
  if (typeof destinationLibrary !== 'string' || !destinationLibrary) throw new TypeError('Explicit destinationLibrary is required');
  const destination = resolve(destinationLibrary);
  const definitions = nativeSeedDefinitions();
  const report = { apply: Boolean(apply), destinationLibrary: destination, complete: false, planned: [], published: [] };
  const library = new AssetLibrary({ workspace: dirname(destination), root: destination });
  for (const { kind, body, files } of definitions) {
    report.planned.push({ kind, id: body.id, definitionHash: sha256(body), files: Object.keys(files).sort() });
    if (apply) {
      const entry = await library.put(kind, body, { files });
      report.published.push({ kind, ...exact(entry), packageRoot: entry.packageRoot });
    }
  }
  if (apply) for (const published of report.published.filter(entry => entry.kind === 'modules')) await library.compile(exact(published));
  report.complete = true;
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    let apply = false, destinationLibrary;
    const args = process.argv.slice(2);
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--apply') apply = true;
      else if (args[i] === '--destination-library' && args[i + 1] && !args[i + 1].startsWith('--')) destinationLibrary = args[++i];
      else throw new Error(`Unknown or incomplete argument: ${args[i]}`);
    }
    console.log(JSON.stringify(await seedModules({ destinationLibrary, apply }), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
