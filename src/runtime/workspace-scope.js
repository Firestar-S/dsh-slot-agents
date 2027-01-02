/**
 * DSH 0.4 separates a Workspace (project identity and directory environment)
 * from the directory a Session currently runs in. Slot Agents keeps its
 * immutable task records and asset library under one stable local directory,
 * while file-facing operations still belong to the Session's current cwd.
 *
 * The resolver is deliberately tolerant of older hosts and minimal test
 * fixtures: without workspaceRegistry it falls back to the header cwd.
 */
export function workspaceScope(ctx, agent) {
  const cwd = agent?.session?.header?.cwd ?? process.cwd();
  let workspaceId = null;
  let directory = cwd;
  let resources = [cwd];
  try {
    const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry;
    const workspace = registry?.resolveBySession?.(agent?.id);
    if (workspace) {
      workspaceId = workspace.id === undefined ? null : String(workspace.id);
      const environmentId = workspace.defaultEnvironmentId;
      const environment = environmentId === undefined
        ? undefined
        : registry.environments?.get?.(environmentId);
      const main = environmentId === undefined
        ? undefined
        : registry.environments?.mainDirectory?.(environmentId);
      if (typeof main === 'string' && main) directory = main;
      else if (typeof workspace.path === 'string' && workspace.path) directory = workspace.path;
      const declared = environment?.resources?.map(resource => resource?.path)
        .filter(path => typeof path === 'string' && path);
      if (declared?.length) resources = declared;
    }
  } catch {
    // A partially initialized Workspace registry must not hide the Session's
    // own cwd. Callers may still address an existing legacy root there.
  }
  const locations = [...new Set([directory, cwd, ...resources].filter(Boolean))];
  return { workspaceId, directory, cwd, locations };
}

/** The actual directory file-facing work uses, even after the Session moves. */
export function executionDirectory(root) {
  return root?.agent?.session?.header?.cwd || root?.cwd || root?.record?.cwd || root?.store?.workspace || process.cwd();
}

export default workspaceScope;
