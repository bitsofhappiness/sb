import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildServer } from '../../packages/platform/server/router';
import { hashPassword } from '../../packages/platform/server/auth/basicAuth';
import { InMemorySecretStore, SECRET_NAMES } from '../../packages/platform/server/secrets/secretStore';
import { registerAppRoutes } from '../app';

function basicHeader(password: string): string {
  return `Basic ${Buffer.from(`admin:${password}`).toString('base64')}`;
}

describe('server integration', () => {
  it('enforces bootstrap auth, password rotation, brief approval gate, and serves public routes', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-srv-'));
    const store = new InMemorySecretStore();
    await store.putNewVersion(SECRET_NAMES.BOOTSTRAP_HASH, await hashPassword('bootstrap-pass'));

    const app = await buildServer({
      secretStore: store,
      repoRoot: tmpDir,
      adminUiDistPath: path.join(process.cwd(), 'packages', 'platform', 'admin-ui', 'dist'),
      registerAppRoutes,
    });

    try {
      // Platform liveness probe is open for Cloud Run
      const healthz = await app.inject({ method: 'GET', url: '/__healthz' });
      assert.equal(healthz.statusCode, 200);
      assert.equal(healthz.json().status, 'ok');

      // Public site & health API are open (do not assert starter-page copy since AI rewrites home.ts)
      const home = await app.inject({ method: 'GET', url: '/' });
      assert.equal(home.statusCode, 200);
      assert.ok(home.body.length > 0);

      const health = await app.inject({ method: 'GET', url: '/api/health' });
      assert.equal(health.statusCode, 200);
      assert.equal(health.json().status, 'ok');

      // Admin API rejects unauthenticated access
      const unauth = await app.inject({ method: 'GET', url: '/__api/platform/settings' });
      assert.equal(unauth.statusCode, 401);

      // Admin UI serves HTML when authenticated
      const adminHtml = await app.inject({
        method: 'GET',
        url: '/__admin',
        headers: { authorization: basicHeader('bootstrap-pass') },
      });
      assert.equal(adminHtml.statusCode, 200);
      assert.ok(adminHtml.body.includes('AI Site Builder'));

      // Bootstrap password allows GET but blocks mutations until rotated
      const settingsGet = await app.inject({
        method: 'GET',
        url: '/__api/platform/settings',
        headers: { authorization: basicHeader('bootstrap-pass') },
      });
      assert.equal(settingsGet.statusCode, 200);
      assert.equal(settingsGet.json().mustRotatePassword, true);

      const blockedMutation = await app.inject({
        method: 'PUT',
        url: '/__api/platform/settings',
        headers: { authorization: basicHeader('bootstrap-pass') },
        payload: { repoUrl: 'https://github.com/example/site.git' },
      });
      assert.equal(blockedMutation.statusCode, 403);
      assert.equal(blockedMutation.json().error, 'PASSWORD_ROTATION_REQUIRED');

      // Rotate password
      const rotate = await app.inject({
        method: 'PUT',
        url: '/__api/platform/settings/password',
        headers: { authorization: basicHeader('bootstrap-pass') },
        payload: { newPassword: 'strong-new-password-123' },
      });
      assert.equal(rotate.statusCode, 200);
      assert.equal(rotate.json().status, 'PASSWORD_ROTATED');

      // Chat creates a brief with a cost action for Cloud SQL
      const chatRes = await app.inject({
        method: 'POST',
        url: '/__api/platform/chat',
        headers: { authorization: basicHeader('strong-new-password-123') },
        payload: {
          sessionId: 'sess_test',
          message: 'Please build a storefront with a Postgres database',
        },
      });
      assert.equal(chatRes.statusCode, 200);
      const brief = chatRes.json().brief;
      assert.ok(brief?.briefId);
      assert.equal(brief.status, 'PENDING_APPROVAL');
      assert.ok(brief.costActions.length >= 1);

      // Building without approval is denied by backend gate
      const deniedBuild = await app.inject({
        method: 'POST',
        url: '/__api/platform/builds',
        headers: { authorization: basicHeader('strong-new-password-123') },
        payload: { briefId: brief.briefId },
      });
      assert.equal(deniedBuild.statusCode, 403);
      assert.equal(deniedBuild.json().error, 'BUILD_GATE_DENIED');

      // Approving without checking cost action is rejected
      const deniedApprove = await app.inject({
        method: 'POST',
        url: `/__api/platform/briefs/${brief.briefId}/approve`,
        headers: { authorization: basicHeader('strong-new-password-123') },
        payload: { costActionIds: [] },
      });
      assert.equal(deniedApprove.statusCode, 400);
      assert.equal(deniedApprove.json().error, 'COST_APPROVAL_REQUIRED');

      // Approving with explicit cost action IDs succeeds
      const approved = await app.inject({
        method: 'POST',
        url: `/__api/platform/briefs/${brief.briefId}/approve`,
        headers: { authorization: basicHeader('strong-new-password-123') },
        payload: { costActionIds: brief.costActions.map((c: { id: string }) => c.id) },
      });
      assert.equal(approved.statusCode, 200);
      assert.equal(approved.json().status, 'APPROVED');
      assert.ok(approved.json().approvals.length >= 1);
    } finally {
      await app.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
