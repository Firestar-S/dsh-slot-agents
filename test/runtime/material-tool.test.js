import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { materialTool } from '../../src/runtime/material-tool.js';

async function fixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'material-tool-'));
  t.after(() => rm(workspace, { recursive: true }));
  await writeFile(join(workspace, 'story.txt'), 'approved');
  const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await writeFile(join(workspace, 'scene.png'), data);
  const call = { id: 'c', instanceId: 'i', status: 'running', readOnly: true, isolation: { contextMode: 'explicit', materials: ['story.txt', 'scene.png'] } };
  const tools = { allow: ['read', 'glob', 'grep', 'read_image'], deny: [] };
  const registry = { callRecord: id => id === call.id && call, instance: () => ({ module: { positions: { reader: { tools } } } }) };
  const saved = [];
  const services = {
    llm: { resolveModelInfo: async () => ({ inputModalities: ['image'] }) },
    attachments: {
      imageLimits: { mediaTypes: ['image/png'], maxImageBytes: 1024, maxMessageImageBytes: 1024 },
      async saveImage(input) {
        saved.push(input);
        return { attachmentId: 'ref', mediaType: input.mediaType, bytes: input.data.length, width: 1, height: 1 };
      },
    },
  };
  const agent = { ctx: { get: name => services[name] }, options: { model: 'm', provider: 'p' } };
  const member = { busy: true, row: { agent }, isolationCallId: 'c', instanceId: 'i', position: 'reader', assignment: { callId: 'c' } };
  const tool = materialTool({ record: { enabled: true }, store: { workspace }, registry }, member);
  const run = args => tool.execute(args, { name: 'material', agent });
  return { tool, run, saved, services, member, call, data, tools };
}

test('material reads and searches with live assignment and operation-specific grants', async t => {
  const { run, member, tools } = await fixture(t);
  const args = { operation: 'read', path: 'story.txt' };
  assert.equal((await run(args)).text, 'approved');
  assert.equal((await run({ operation: 'list' })).items.length, 2);
  assert.equal((await run({ operation: 'search', query: 'approved' })).items.length, 1);
  await assert.rejects(run({ ...args, path: 'SECRET' }), error => !error.message.includes('SECRET'));
  tools.deny.push('read');
  await assert.rejects(run(args), /not authorized/);
  tools.deny.pop();
  member.assignment = { callId: 'another' };
  await assert.rejects(run(args), /not authorized/);
});

test('material image commits to DSH and emits only a durable image block, rechecking on revocation', async t => {
  const { tool, run, saved, services, call, data } = await fixture(t);
  const args = { operation: 'image', path: 'scene.png' };
  const result = await run(args);
  assert.deepEqual(saved, [{ data, mediaType: 'image/png' }]);
  assert.deepEqual(tool.output.render(args, result)[1], { type: 'image', attachment: { attachmentId: 'ref', mediaType: 'image/png', width: 1, height: 1, bytes: data.length } });
  assert.ok(!JSON.stringify(result).includes('iVBOR'));
  services.llm.resolveModelInfo = async () => ({ inputModalities: ['text'] });
  await assert.rejects(run(args), /image-capable/);
  services.llm.resolveModelInfo = async () => { call.isolation.materials = ['story.txt']; return { inputModalities: ['image'] }; };
  await assert.rejects(run(args), /not authorized/);
  assert.equal(saved.length, 1);
});
