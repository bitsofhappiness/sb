import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CostApprovalLog } from '../../packages/platform/server/agent/costApprovalLog';
import { IamGranter } from '../../packages/platform/server/mcp/iamGranter';

describe('IamGranter', () => {
  it('blocks privileged roles and unapproved grants, allows approved roles', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-iam-'));
    try {
      const log = new CostApprovalLog(tmpDir, 'test-secret');
      const granter = new IamGranter(log);

      await assert.rejects(
        () =>
          granter.ensureApprovedRoles('brf_1', {
            id: 'c1',
            resourceKind: 'bad',
            spec: 'x',
            estimatedMonthlyUsd: 0,
            requiredRoles: ['roles/owner'],
            approvalId: 'apr_fake',
          }),
        /IAM_POLICY_VIOLATION/
      );

      await assert.rejects(
        () =>
          granter.ensureApprovedRoles('brf_1', {
            id: 'c2',
            resourceKind: 'bigquery_dataset',
            spec: 'US',
            estimatedMonthlyUsd: 5,
            requiredRoles: ['roles/bigquery.admin'],
          }),
        /IAM_APPROVAL_REQUIRED/
      );

      const entry = await log.appendApproval({
        briefId: 'brf_1',
        resourceKind: 'bigquery_dataset',
        spec: 'US',
        estimatedMonthlyUsd: 5,
        requiredRoles: ['roles/bigquery.admin'],
      });

      const res = await granter.ensureApprovedRoles('brf_1', {
        id: 'c2',
        resourceKind: 'bigquery_dataset',
        spec: 'US',
        estimatedMonthlyUsd: 5,
        requiredRoles: ['roles/bigquery.admin'],
        approvalId: entry.approvalId,
      });

      assert.deepEqual(res.granted, ['roles/bigquery.admin']);
      assert.equal(res.simulated, true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
