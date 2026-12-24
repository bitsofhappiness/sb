import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CostApprovalLog } from '../../packages/platform/server/agent/costApprovalLog';

describe('CostApprovalLog', () => {
  it('appends HMAC-signed approval entries and verifies integrity', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-cost-'));
    try {
      const log = new CostApprovalLog(tmpDir, 'test-signing-secret');
      const entry = await log.appendApproval({
        briefId: 'brf_1234',
        resourceKind: 'cloud_sql_postgres',
        spec: 'db-f1-micro, us-central1',
        estimatedMonthlyUsd: 10,
      });

      assert.equal(await log.hasValidApproval('brf_1234', entry.approvalId), true);
      assert.equal(await log.hasValidApproval('brf_other', entry.approvalId), false);

      // Tamper detection: alter JSONL line and confirm signature check rejects it
      const tampered = (await fs.readFile(log.path, 'utf8')).replace('10', '9999');
      await fs.writeFile(log.path, tampered, 'utf8');
      assert.equal(await log.hasValidApproval('brf_1234', entry.approvalId), false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
