#!/usr/bin/env node
/** Opt-in real DSH + DeepSeek acceptance. No mocked adapters or role tool driving. */
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, readFile, writeFile, symlink, realpath } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { seedModules } from './seed-modules.mjs';

const checkout = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packageName = JSON.parse(await readFile(join(checkout, 'package.json'), 'utf8')).name;
function visibleToolNames(agent) {
  const tools = agent.ctx.tools;
  if (typeof tools?.getAll === 'function') return tools.getAll(agent).map(tool => tool.name);
  if (typeof tools?.schemas === 'function') return tools.schemas(agent).map(tool => tool.name);
  throw new Error('Agent tool registry is unavailable');
}
const arg = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const live = process.argv.includes('--live');
const reasoningEffort = arg('--reasoning-effort') ?? 'high';
const malformedRetries = Number(arg('--malformed-retries') ?? 0);
if (![0, 1].includes(malformedRetries)) throw new Error('Only zero or one explicit malformed-response retry is allowed');
if (!['off', 'low', 'high', 'max'].includes(reasoningEffort)) throw new Error('Unsupported DeepSeek reasoning effort');
const originalHome = process.env.DSH_HOME ?? join(homedir(), '.dsh');
async function locateDshPackage() {
  if (arg('--dsh-package')) return realpath(arg('--dsh-package'));
  const executable = execFileSync('bash', ['-c', 'command -v dsh'], { encoding: 'utf8' }).trim();
  const launcher = await readFile(await realpath(executable), 'utf8');
  const absolute = launcher.match(/cmd-shim-target=(\/[^\n]+\/lib\/bin\.js)/)?.[1];
  if (absolute) return realpath(resolve(absolute, '../../package.json'));
  const relative = launcher.match(/\$basedir(?:_abs)?\/([^"\s]+\/node_modules\/@deepseek-ai\/dsh\/lib\/bin\.js)/)?.[1];
  if (!relative) throw new Error('Cannot resolve installed DSH; pass --dsh-package /absolute/path/package.json');
  return realpath(resolve(dirname(executable), relative, '../../package.json'));
}
const dshPackage = await locateDshPackage();
const hostRequire = createRequire(dshPackage);
const { runProfile } = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh/profile-boot')));
const { createLaunchEnvironmentSnapshot } = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-launch-environment')));
const { parse } = createRequire(hostRequire.resolve('@deepseek-ai/dsh-app-boot'))('yaml');
let key = process.env.DEEPSEEK_API_KEY;
if (!key && live) {
  const document = parse(await readFile(arg('--credentials') ?? join(originalHome, '.credentials.yaml'), 'utf8'));
  key = document.refs?.DEEPSEEK_API_KEY;
}
if (live && !key) throw new Error('DeepSeek API credential unavailable; no alternate backend permitted');
const runDir = await mkdtemp(join(checkout, '../tmp/real-host-'));
const workspace = join(runDir, 'workspace'), home = join(runDir, 'home'), artifacts = join(runDir, 'artifacts');
const profile = join(home, 'profiles', 'acceptance');
await Promise.all([workspace, artifacts, profile].map(path => mkdir(path, { recursive: true })));
const installDir = join(profile, 'node_modules', ...packageName.split('/'));
await mkdir(dirname(installDir), { recursive: true });
await symlink(checkout, installDir, 'dir');
await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'slot-real-host-acceptance', private: true, type: 'module', dependencies: { [packageName]: `link:${checkout}` }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', packageName] } } }, null, 2));
await writeFile(join(profile, 'cordis.yml'), '[]\n');
const disabled = ['headless-startup', 'headless-runner', 'credentials', 'authorization', 'deepseek-account', 'llm-deepseek-account', 'llm-pi-ai', 'session-title-llm', 'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'settings', 'hmr', 'session-telemetry-otel', 'plugin-manager', 'config-editor'];
await writeFile(join(profile, 'cordis.patch.yml'), `${disabled.map(id => `- id: ${id}\n  disabled: true`).join('\n')}\n- id: sandbox-policy\n  inject: []\n  config:\n    mode: workspace-write\n    workspaceRoot: ${JSON.stringify(workspace)}\n    additionalWritableRoots: []\n- id: llm-deepseek\n  config:\n    apiKeyEnv: DEEPSEEK_API_KEY\n    baseURL: https://api.deepseek.com/anthropic\n${malformedRetries ? '    retryPolicy:\n      mode: normal\n      maxRetries: 1\n      retryableCodes: [MALFORMED_RESPONSE]\n      backoff:\n        initialDelayMs: 100\n        maxDelayMs: 100\n        jitterRatio: 0\n' : ''}- insert:\n    - id: agent-preset-registry\n      name: '@deepseek-ai/dsh-agent-preset-registry'\n      config:\n        default: slot-agents-worker\n`);
await seedModules({ destinationLibrary: join(workspace, 'library'), apply: true });
await mkdir(join(workspace, 'data'));
const fixtures = { 'pass.txt': '00000001\n00000002\n00000003\n00000004\n0000000A\n', 'inverse.txt': '00000001\n00000002\n00000003\n00000004\nFFFFFFF5\n' };
for (const [name, text] of Object.entries(fixtures)) await writeFile(join(workspace, 'data', name), text);
const hash = text => createHash('sha256').update(text).digest('hex');
const sourceFiles = ['src/runtime/host-adapter.js', 'src/runtime/module-runtime.js', 'src/module/tools.js', 'src/module/role-contracts.js', 'src/plugin.js', 'src/runtime/model-projection.js', 'src/runtime/task-context.js', 'src/runtime/task-archive.js', 'src/runtime/clerk-history.js'];
const sourceHashes = Object.fromEntries(await Promise.all(sourceFiles.map(async file => [file, hash(await readFile(join(checkout, file), 'utf8'))])));
const report = { runDir, workspace, sourceHashes, host: { package: dshPackage, version: JSON.parse(await readFile(dshPackage, 'utf8')).version }, provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort, malformedRetries, live, events: [], requests: [], errors: [], stages: [] };
const artifact = () => writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
process.env.DSH_HOME = home;
process.env.DSH_TELEMETRY_DISABLED = '1';
process.env.SLOT_AGENTS_TICK_MS = '0';
process.chdir(workspace);
const values = { ...process.env, ...(key ? { DEEPSEEK_API_KEY: key } : {}) };
// Credential exists only in memory in the launch snapshot, not on disk or in report.
const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values }]);
console.log(JSON.stringify({ event: 'run-start', runDir, live, provider: report.provider, model: report.model, reasoningEffort, malformedRetries }));
let app, handle, runtime, root, requests = 0;
async function settleDrivers() {
  for (let pass = 0; pass < 30; pass++) {
    checkFailure();
    await Promise.race([
      Promise.all([...app.ctx.agents.list()].map(agent => agent.whenIdle())),
      new Promise((_resolve, reject) => { const timer = setTimeout(() => reject(new Error('Driver idle wait exceeded 30s')), 30000); timer.unref(); }),
    ]);
    await Promise.all([...runtime.operations, ...runtime.queues.values()]);
    if (![...runtime.members.values()].some(member => member.busy) && !runtime.operations.size && !runtime.queues.size && !root.record.deliveries.some(item => ['queued', 'sent', 'unconfirmed'].includes(item.state))) return;
  }
  throw new Error('Real Host drivers did not settle after accepted outputs');
}
const maxRequests = Number(arg('--max-requests') ?? 70);
const deadlineMs = Number(arg('--timeout-ms') ?? 600000);
const abortTest = new AbortController();
process.once('SIGTERM', () => { abortTest.abort(); changed(); });
const checkFailure = () => {
  if (abortTest.signal.aborted) throw new Error('Acceptance explicitly stopped; no completion asserted');
  const fatal = report.errors.find(row => row.role !== 'Clerk');
  if (root.record.paused || fatal) throw new Error(fatal?.reason?.error?.message ?? root.record.pauseReason ?? 'Host error');
  // A failed read-only query may be handled naturally by the real Coordinator;
  // retain its error but do not abort a recoverable user journey prematurely.
};
let wake;
const changed = () => { wake?.(); wake = null; };
const checkpoint = () => { report.requestCount = requests; report.observedAt = Date.now(); return artifact(); };
const waitChange = ms => new Promise(resolve => { const timer = setTimeout(() => { wake = null; resolve(); }, ms); wake = () => { clearTimeout(timer); resolve(); }; });
try {
  app = await runProfile({ environment, profile: 'acceptance', patchFiles: [], args: [] });
  const checkpointTimer = setInterval(() => { checkpoint().catch(error => console.error('Acceptance checkpoint failed:', error.message)); }, 5000);
  checkpointTimer.unref();
  app.ctx.effect(() => () => clearInterval(checkpointTimer));
  const ctx = app.ctx;
  const module = await import(pathToFileURL(join(checkout, 'src/plugin.js')));
  runtime = module.currentRuntime();
  if (!runtime) throw new Error('Real plugin failed to mount');
  ctx.on('session/event', (session, event) => {
    if (!['step/start', 'request/header', 'turn/end', 'tool/result', 'assistant/message', 'user/message', 'llm/retry'].includes(event.type)) return;
    const member = runtime.members.get(String(session.id));
    const row = { sessionId: String(session.id), role: member?.role ?? 'Coordinator', callId: member?.assignment?.callId ?? null, type: event.type, seq: event.seq, at: event.time };
    if (event.type === 'request/header') {
      const header = event.data?.header?.config ?? {};
      row.provider = header.provider; row.model = header.model;
      report.requests.push(row);
    }
    if (event.type === 'user/message') { row.source = event.data?.source; row.content = event.data?.content; }
    if (event.type === 'llm/retry') { row.retry = event.data; report.retries ??= []; report.retries.push(row); }
    if (event.type === 'tool/result' && row.isError && /Unknown user task/.test(JSON.stringify(row.content))) { report.taskLookupFailures = (report.taskLookupFailures ?? 0) + 1; row.taskLookupFailure = true; }
    if (event.type === 'turn/end') row.reason = event.data?.reason;
    if (event.type === 'assistant/message') row.content = event.data?.message?.content?.filter(block => ['text', 'tool-call'].includes(block.type));
    if (event.type === 'tool/result') {
      row.toolCallId = event.data?.message?.toolCallId;
      row.isError = event.data?.message?.isError === true;
      row.content = event.data?.message?.content;
      if (row.isError) row.toolError = row.content;
    }
    report.events.push(row);
    if (row.reason?.kind === 'error') report.errors.push(row);
    changed();
  });
  ctx.on('agent/created', ({ agent }) => {
    agent.ctx.on('agent/request', async (_request, next) => {
      if (!live) throw new Error('Preflight mode does not permit model requests');
      const selection = agent.model.current();
      if (selection?.provider !== 'deepseek-official') throw new Error('Acceptance forbids non-DeepSeek provider');
      if (++requests > maxRequests) throw new Error('Acceptance model-request budget exceeded');
      report.requestRoutes ??= [];
      report.requestRoutes.push({ sessionId: String(agent.id), role: runtime.members.get(String(agent.id))?.role ?? 'Coordinator', ...selection });
      return next();
    });
  });
  handle = await ctx.agents.create({ sessionId: `session-${randomUUID()}`, meta: { cwd: workspace, agentPreset: 'slot-agents-worker' }, agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort },
    setup: async (actx, agent) => { await ctx.agentPresets.mount(actx, 'slot-agents-worker'); ctx.permissionPresets.set(agent.session, 'workspace-write'); } });
  const rootDeadline = Date.now() + 5000;
  for (;;) {
    try { root = runtime.root(String(handle.agent.id)); break; }
    catch (error) {
      if (error.message !== 'Native module root not initialized' || Date.now() >= rootDeadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  report.rootId = root.id;
  report.nativeToolCatalog = root.nativeToolCatalog.map(tool => tool.name);
  report.roleModels = [...runtime.members.values()].map(member => ({ id: member.id, role: member.role, route: member.row.agent.model.current() }));
  if (report.roleModels.some(row => row.route?.provider !== 'deepseek-official' || !row.route?.model)) throw new Error('A real admitted role has no DeepSeek model route');
  // Register every shipped package tool in the REAL Host registry. This is free
  // of model calls and catches unsupported output schemas before a user hires.
  const { materializePackageTools } = await import(pathToFileURL(join(checkout, 'src/module/tools.js')));
  const seededTools = [];
  for (const item of (await root.library.list('skills')).entries) {
    const entry = await root.library.resolve('skills', { id: item.id, revision: item.revision, hash: item.hash });
    const tools = await materializePackageTools(entry, { authorize: () => false });
    for (const tool of tools) { const dispose = ctx.tools.register(tool); seededTools.push(tool.name); dispose(); }
  }
  report.preflightPackageTools = seededTools;
  // Exercise the actual filesystem provider, not the tool's marketing text.
  const globProbe = join(workspace, 'glob-probe');
  await mkdir(join(globProbe, '.nested'), { recursive: true });
  await writeFile(join(globProbe, '.hidden'), 'hidden');
  await writeFile(join(globProbe, '.nested/ignored.txt'), 'nested');
  await writeFile(join(globProbe, '.gitignore'), '*\\n');
  report.coordinatorTools = visibleToolNames(handle.agent);
  if (report.coordinatorTools.some(name => ['read', 'glob', 'grep', 'bash', 'write', 'edit'].includes(name))) throw new Error('Coordinator retained direct file tools');
  const probe = await runtime.adapter.createRole({ id: `session-${randomUUID()}`, role: 'Agent', rootAgent: handle.agent, presetId: 'slot-agents-worker', prompt: 'Read-only Host tool preflight.', tools: [], nativeTools: ['glob'], assignment: () => ({ approved: true, status: 'executing' }) });
  const globTool = ctx.tools.get('glob', probe.agent);
  const globResult = await globTool.execute({ pattern: '**/*', path: globProbe }, { agent: probe.agent, name: 'glob', signal: new AbortController().signal });
  await probe.dispose();
  if (!globResult.paths.some(path => path.endsWith('/.hidden')) || !globResult.paths.some(path => path.endsWith('/.nested/ignored.txt'))) throw new Error('Actual glob did not enumerate hidden/ignored descendants');
  report.preflightGlob = globResult;
  report.preflightRoleRoutes = [];
  for (const role of ['Supervisor', 'Reviewer', 'Provisioner', 'Agent', 'Clerk']) {
    const row = await runtime.adapter.createRole({ id: `session-${randomUUID()}`, role, rootAgent: handle.agent, presetId: 'slot-agents-worker', prompt: `Preflight ${role}: no assigned work.`, tools: [], nativeTools: [] });
    const route = row.agent.model.current();
    report.preflightRoleRoutes.push({ role, route });
    if (route?.provider !== 'deepseek-official' || route.model !== 'deepseek-flash') throw new Error(`Actual ${role} factory lost root model selection`);
    await row.dispose();
  }
  report.stages.push({ name: 'real-host-preflight', passed: true });
  // Surface protocol probe inside a real Session: verifies append/replace and
  // audit retention against the installed Host, never a fake deletion array.
  const archiveSecret = `SURFACE_ONLY_${randomUUID()}`;
  let probeSeq;
  await handle.agent.runMaintenance(async () => {
    probeSeq = handle.agent.session.append('developer/message', { turn: 1, step: 1,
      message: { id: randomUUID(), role: 'developer', source: { kind: 'acceptance-fixture' }, content: [{ type: 'text', text: archiveSecret }] } }, { surfaceOp: 'append' }).seq;
    handle.agent.session.append('developer/message', { turn: 1, step: 1,
      message: { id: randomUUID(), role: 'developer', source: { kind: 'acceptance-fixture' }, content: [] } },
    { surfaceOp: { op: 'replace', startSeq: probeSeq, endSeq: probeSeq }, sourceEventSeqs: [probeSeq] });
  });
  const surfaceAfter = await ctx.sessionQuery.readSurface(root.id);
  if (JSON.stringify(surfaceAfter.events).includes(archiveSecret)) throw new Error('Native surface replacement did not remove probe content');
  const auditAfter = await ctx.sessionQuery.readSession(root.id);
  if (!JSON.stringify(auditAfter.events).includes(archiveSecret)) throw new Error('Native surface replacement deleted audit history');
  report.archiveProbe = { protocol: 'native-replace', removedFromSurface: true, auditRetained: true };
  report.stages.push({ name: 'native-surface-probe', passed: true });

  if (live) {
    const prompt = '请通过模块团队完成文件校验，不要自行计算或直接执行校验脚本。查找 validate-with-loaded-skill 模块与 sum-check、sum-inverse-check 两个 skill，创建两个独立实例，分别绑定这两种 skill，检查工作目录 data 下的两个文件。返回两份逐文件 verdict 和证据；核对结果后通过 accept_output 验收两次调用。不要要求我手工提供库内可查到的版本/hash，也不要轮询，等角色通知继续。';
    handle.agent.followup({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: prompt }], source: { kind: 'user' } });
    const until = Date.now() + deadlineMs;
    while (Date.now() < until) {
      checkFailure();
      const accepted = root.record.moduleCalls.filter(call => call.status === 'succeeded' && call.acceptance === 'accepted');
      if (accepted.length >= 2) { await settleDrivers(); break; }
      await waitChange(1000);
    }
    const calls = root.record.moduleCalls.filter(call => call.status === 'succeeded' && call.acceptance === 'accepted');
    if (calls.length !== 2) throw new Error(`Expected two accepted real calls, got ${calls.length}`);
    report.calls = calls;
    if (new Set(calls.map(call => call.instanceId)).size !== 2) throw new Error('Expected isolated sibling instances');
    for (const call of calls) {
      const instance = root.registry.instance(call.instanceId);
      const skill = instance.bindings.validationSkill.ref.id;
      const files = call.result.outputs.files.value;
      const paths = files.map(file => file.path.replace(`${workspace}/`, '').replace(/^\.\//, '')).sort();
      if (JSON.stringify(paths) !== JSON.stringify(['data/inverse.txt', 'data/pass.txt'])) throw new Error('Expected exact unique two-file coverage');
      if (call.result.outputs.verdict.value !== 'fail') throw new Error('Overall verdict must be fail for this mixed fixture');
      for (const file of files) {
        const expected = skill === 'sum-check' ? (file.path.endsWith('pass.txt') ? 'pass' : 'fail') : (file.path.endsWith('inverse.txt') ? 'pass' : 'fail');
        if (file.verdict !== expected) throw new Error(`Incorrect ${skill} verdict for ${file.path}`);
      }
    }
    report.stages.push({ name: 'two-instances-natural-language', passed: true });
    // A second user turn must reuse an existing instance without manual tool calls.
    const reusedId = calls[0].instanceId;
    const second = `请复用刚才实例 ${reusedId}，再次校验 data 目录，不要创建新实例；核对并验收这个新调用，说明与上次调用的区别。`;
    handle.agent.followup({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: second }], source: { kind: 'user' } });
    const untilSecond = Date.now() + deadlineMs;
    while (Date.now() < untilSecond) {
      checkFailure();
      if (root.record.moduleCalls.some(call => !calls.some(old => old.id === call.id) && call.instanceId === reusedId && call.acceptance === 'accepted')) { await settleDrivers(); break; }
      await waitChange(1000);
    }
    if (!root.record.moduleCalls.some(call => !calls.some(old => old.id === call.id) && call.instanceId === reusedId && call.acceptance === 'accepted')) throw new Error('Repeated instance call did not finish and get accepted');
    if (root.record.moduleInstances.length !== 2) throw new Error('Reuse journey created unexpected extra instances');
    const repeated = root.record.moduleCalls.find(call => !calls.some(old => old.id === call.id) && call.instanceId === reusedId && call.acceptance === 'accepted');
    const repeatedPaths = repeated.result.outputs.files.value.map(file => file.path.replace(`${workspace}/`, '').replace(/^\.\//, '')).sort();
    if (JSON.stringify(repeatedPaths) !== JSON.stringify(['data/inverse.txt', 'data/pass.txt']) || repeated.result.outputs.verdict.value !== 'fail') throw new Error('Repeated call failed fixture oracle');
    for (const file of repeated.result.outputs.files.value) {
      const expected = root.registry.instance(reusedId).bindings.validationSkill.ref.id === 'sum-check' ? (file.path.endsWith('pass.txt') ? 'pass' : 'fail') : (file.path.endsWith('inverse.txt') ? 'pass' : 'fail');
      if (file.verdict !== expected) throw new Error('Repeated call returned an incorrect per-file verdict');
    }
    report.calls = root.record.moduleCalls;
    const successfulToolIds = new Set(report.events.filter(event => event.type === 'tool/result' && !event.isError).map(event => event.toolCallId));
    for (const call of report.calls) {
      const successfulChecks = report.events.filter(event => event.role === 'Agent' && event.callId === call.id && event.type === 'assistant/message').flatMap(event => event.content ?? []).filter(block => block.type === 'tool-call' && /__check__/.test(block.name) && successfulToolIds.has(block.id));
      if (successfulChecks.length < 2) throw new Error(`Call ${call.id} lacks real successful skill tool evidence`);
    }
    const coordinatorCalls = report.events.filter(event => event.role === 'Coordinator' && event.type === 'assistant/message').flatMap(event => event.content ?? []).filter(block => block.type === 'tool-call');
    if (coordinatorCalls.some(block => ['read', 'glob', 'grep', 'write', 'edit', 'bash'].includes(block.name))) throw new Error('Coordinator performed direct file work');
    // Inspection before acting on a completion notice is legitimate; a poll loop
    // is repeated inspection of the SAME call. Business success is decided by
    // accepted calls below, never by transcript length.
    const inspected = coordinatorCalls.filter(block => block.name === 'inspect_call').map(block => { try { return JSON.parse(block.arguments).callId; } catch { return null; } });
    const distinct = new Set(inspected.filter(Boolean));
    if (inspected.length !== distinct.size || inspected.some(id => !id)) throw new Error('Coordinator repeatedly inspected the same call or sent invalid ids');
    const taskCards = root.context.state.tasks;
    // Round two continues both live tasks; it may select one or both, but must
    // remain attributable. It must never create an untracked second user turn.
    if (!taskCards.length || taskCards.some(task => !task.callIds.length && !task.instanceIds.length)) throw new Error('Routing task has no dispatched work attribution');
    for (const task of taskCards) {
      if (task.callIds.length < 1) throw new Error('Coordinator dispatch was not attributed to its user task');
      const owned = root.context.state.turns.filter(turn => turn.taskIds.includes(task.id));
      const plan = root.context.plan(handle.agent.session, task.id, (await ctx.sessionQuery.readSurface(root.id)).events);
      // Final answers/results and call notices are owned; planning/detail never entered routing.
      if (!plan.seqs.length) throw new Error('Completed user turn has no attributable Coordinator context');
      report.taskAttribution ??= [];
      report.taskAttribution.push({ id: task.id, calls: task.callIds.length, contexts: plan.seqs.length, turns: owned.length });
    }
    const detailLeak = report.events.filter(event => event.role === 'Coordinator' && event.source?.kind === 'agent-message').some(event => /verdict|files\\"|evidence|outputContract/i.test(JSON.stringify(event.content ?? '')));
    if (detailLeak) throw new Error('Task details leaked into Coordinator routing notifications');
    if (report.taskLookupFailures) throw new Error(`Task routing cards addressed an unknown task ${report.taskLookupFailures} time(s)`);
    const roleReports = report.events.filter(event => event.type === 'user/message' && event.source?.kind === 'agent-message');
    if (!roleReports.length || roleReports.some(event => !event.source.senderSessionId || event.source.form !== 'relay')) throw new Error('Role notifications lost native sender provenance');
    report.stages.push({ name: 'coordinator-boundaries-and-native-relays', passed: true });
    report.stages.push({ name: 'repeat-instance-natural-language', passed: true });
  }
  for (const [name, text] of Object.entries(fixtures)) if (hash(await readFile(join(workspace, 'data', name), 'utf8')) !== hash(text)) throw new Error('Read-only input fixture was modified');
  report.passed = true;
} catch (error) {
  report.passed = false; report.failure = { message: error.message, stack: error.stack }; process.exitCode = 1;
} finally {
  report.requestCount = requests;
  if (root) report.finalStatus = runtime.status(root.id);
  await artifact();
  console.log(JSON.stringify({ event: 'run-result', passed: report.passed, failure: report.failure?.message, requestCount: requests, runDir }));
  // No live business tasks exist in this isolated host. Cancel outstanding drivers
  // before draining the app; never edit signed state to manufacture completion.
  if (app) {
    for (const agent of app.ctx.agents.list()) if (agent.status !== 'idle') agent.cancel?.({ kind: 'hook', reason: 'Acceptance run finished' });
    // Drain runtime-owned role sessions before Cordis tears down adapter guards.
    if (runtime) await runtime.dispose();
    await app.ctx.fiber.dispose();
  }
}
