import { join } from 'node:path';

/** Native asset packages and per-root runtime records share one workspace library. */
export const LIBRARY_ROOT_NAME = 'library';
export const LIBRARY_CATEGORIES = Object.freeze({ document: 'document', skill: 'skill', module: 'module', tool: 'tool', taskRecord: 'task-record' });
export const CATALOG_KINDS = Object.freeze({ documents: 'document', skills: 'skill', modules: 'module', tools: 'tool' });
const text = (value, label) => {
  if (typeof value !== 'string' || !value) throw new TypeError(`${label} must be a non-empty string`);
  return value;
};
export function libraryRoot(workspace) {
  const root = text(workspace, 'workspace');
  return join(root, LIBRARY_ROOT_NAME);
}
export function libraryCategoryDir(workspace, category) {
  if (!Object.values(LIBRARY_CATEGORIES).includes(category)) throw new Error(`Unknown library category '${category}'`);
  return join(libraryRoot(workspace), category);
}
export function catalogKindDir(workspace, kind) {
  const category = CATALOG_KINDS[kind];
  if (!category) throw new Error(`Unknown library kind '${kind}'`);
  return join(libraryRoot(workspace), category);
}
export function taskRecordRoot(workspace) { return libraryCategoryDir(workspace, LIBRARY_CATEGORIES.taskRecord); }
export function taskRecordDir(workspace, rootId) { return join(taskRecordRoot(workspace), text(rootId, 'rootId')); }
