import { AppError, conflict, invalidInput } from '../core/errors.js';
import { normalizeDocumentSpec } from '../module/assets.js';
import { normalizeExactRef } from '../module/ports.js';

const textLimit = 512 * 1024;
// A one-byte character may occupy six bytes when escaped as JSON (\u0000).
export const documentRequestLimit = 6 * textLimit + 65536;

function checkText(text) {
  if (!text.isWellFormed()) throw invalidInput('正文必须是有效的 UTF-8 文本');
  if (Buffer.byteLength(text) > textLimit) throw new AppError('工作台文档正文不能超过 512 KiB', { code: 'INVALID_INPUT', status: 413 });
}

export async function readDocument(library, { id, revision, hash }) {
  const ref = normalizeExactRef({ id, revision: Number(revision), hash });
  const entry = await library.resolve('documents', ref);
  checkText(entry.body.text);
  return { definition: entry.body, scope: entry.scope ?? 'workspace' };
}

/** Called inside the root queue. Publication independently rechecks the head and review hash. */
export async function saveDocumentDraft(runtime, root, args, verifySession) {
  const verify = () => {
    verifySession();
    if (root.agent.status !== 'idle') throw conflict('请等待协调员空闲后再保存草稿');
  };
  verify();
  const { draftId, expectedHash } = args;
  const definition = normalizeDocumentSpec(args.definition);
  checkText(definition.text);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(definition.id) || ['prototype', 'constructor'].includes(definition.id)) throw invalidInput('文档 ID 无效');
  if (typeof definition.description !== 'string' || Buffer.byteLength(JSON.stringify({ ...definition, text: '' })) > 65536) throw invalidInput('文档元数据无效或超过 64 KiB');
  let previous;
  if (draftId !== undefined || expectedHash !== undefined) {
    if (typeof draftId !== 'string' || !draftId || typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash)) throw invalidInput('请提供草稿 ID 和内容指纹');
    previous = root.authoring.get(draftId);
    if (previous.kind !== 'documents' || previous.definition.id !== definition.id) throw invalidInput('草稿与文档身份不一致');
    if (previous.status !== 'pending' || previous.contentHash !== expectedHash) throw conflict('草稿已变化，请刷新后重试');
  }
  const rawBase = args.base === undefined ? previous?.base : args.base;
  const base = rawBase == null ? null : normalizeExactRef(rawBase);
  if (base && base.id !== definition.id) throw invalidInput('文档与基础版本 ID 不一致');
  if (previous && (previous.base?.hash !== base?.hash || previous.base?.revision !== base?.revision)) throw conflict('不可更换草稿的基础版本');
  let head;
  try { head = await root.library.latest('documents', definition.id); }
  catch (error) { if (error.code !== 'PACKAGE_NOT_FOUND') throw error; }
  if (head?.hash !== base?.hash || head?.revision !== base?.revision) throw conflict('文档已存在或版本已变化，请从最新版本编辑');
  verify();
  // Preserve inherited attachments without sending file bytes through the editor.
  const provenance = base ? { kind: 'merge-patch', inheritAttachments: true, source: 'document-editor' } : { kind: 'document-editor' };
  const draft = root.authoring.draft('documents', definition, previous?.files ?? {}, { base, replaces: draftId, provenance });
  try {
    runtime.recordDraft(root, root.coordinator, draft);
    if (previous) root.authoring.discard(draftId, { reason: `Replaced by ${draft.id}` });
    await runtime.save(root);
  } catch (error) {
    // A failed checkpoint must not leave the last saved draft discarded in memory.
    const drafts = root.record.assetDrafts;
    const added = drafts.findIndex(item => item.id === draft.id);
    if (added >= 0) drafts.splice(added, 1);
    const replaced = previous ? drafts.findIndex(item => item.id === draftId) : -1;
    if (replaced >= 0) drafts[replaced] = previous;
    delete root.record.assetDraftOwners?.[draft.id];
    throw error;
  }
  return { draftId: draft.id };
}
