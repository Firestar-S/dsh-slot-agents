import test from 'node:test';
import assert from 'node:assert/strict';
import { workspaceScope } from '../../src/runtime/workspace-scope.js';

test('workspace scope prefers the Workspace directory environment and keeps the Session cwd', () => {
  const environment = { resources: [{ kind: 'dir', path: '/project/main' }, { kind: 'dir', path: '/project/docs' }] };
  const registry = {
    resolveBySession(id) {
      assert.equal(id, 'session-1');
      return { id: 'workspace-1', defaultEnvironmentId: 'env-1' };
    },
    environments: {
      get(id) { assert.equal(id, 'env-1'); return environment; },
      mainDirectory(id) { assert.equal(id, 'env-1'); return '/project/main'; },
    },
  };
  const scope = workspaceScope({ get: name => name === 'workspaceRegistry' ? registry : undefined }, {
    id: 'session-1', session: { header: { cwd: '/project/docs' } },
  });
  assert.equal(scope.workspaceId, 'workspace-1');
  assert.equal(scope.directory, '/project/main');
  assert.equal(scope.cwd, '/project/docs');
  assert.deepEqual(scope.locations, ['/project/main', '/project/docs']);
});

test('workspace scope falls back to the Session cwd without a live Workspace registry', () => {
  const scope = workspaceScope({ get() { throw new Error('service unavailable'); } }, {
    id: 'legacy', session: { header: { cwd: '/legacy/project' } },
  });
  assert.equal(scope.workspaceId, null);
  assert.equal(scope.directory, '/legacy/project');
  assert.deepEqual(scope.locations, ['/legacy/project']);
});

test('workspace scope includes old and newly declared directories for locating existing records', () => {
  const registry = {
    resolveBySession: () => ({ id: 'workspace-2', defaultEnvironmentId: 'env-2' }),
    environments: {
      get: () => ({ resources: [{ kind: 'dir', path: '/project/new' }, { kind: 'dir', path: '/project/old' }] }),
      mainDirectory: () => '/project/new',
    },
  };
  const scope = workspaceScope({ get: () => registry }, { id: 's', session: { header: { cwd: '/project/current' } } });
  assert.deepEqual(scope.locations, ['/project/new', '/project/current', '/project/old']);
});
