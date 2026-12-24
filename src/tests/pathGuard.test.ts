import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  assertDiffOutsideProtectedZone,
  assertWritablePath,
  isProtectedPath,
} from '../../packages/platform/server/agent/pathGuard';

describe('pathGuard', () => {
  const root = path.resolve('/tmp/test-workspace');

  it('allows writes inside src/', () => {
    const resolved = assertWritablePath(root, 'src/pages/about.ts');
    assert.equal(resolved, path.join(root, 'src/pages/about.ts'));
    assert.equal(isProtectedPath('src/pages/about.ts'), false);
  });

  it('blocks writes to protected platform paths', () => {
    const blocked = [
      'packages/platform/server/router.ts',
      'packages/platform/admin-ui/dist/index.html',
      '.ai/cost-approvals.jsonl',
      '.github/workflows/ci.yml',
      'Dockerfile',
      'app.json',
      'deploy.sh',
      '.agentignore',
    ];
    for (const rel of blocked) {
      assert.equal(isProtectedPath(rel), true, `Expected ${rel} to be protected`);
      assert.throws(() => assertWritablePath(root, rel), /PROTECTED_ZONE_VIOLATION/);
    }
  });

  it('blocks directory traversal and absolute paths', () => {
    assert.throws(() => assertWritablePath(root, '../escape.txt'), /SECURITY_VIOLATION/);
    assert.throws(() => assertWritablePath(root, '/etc/passwd'), /SECURITY_VIOLATION/);
  });

  it('fails diff check if any changed file is protected', () => {
    assert.doesNotThrow(() =>
      assertDiffOutsideProtectedZone(['src/app.ts', 'src/pages/home.ts'])
    );
    assert.throws(
      () => assertDiffOutsideProtectedZone(['src/app.ts', 'Dockerfile']),
      /PROTECTED_ZONE_VIOLATION/
    );
  });
});
