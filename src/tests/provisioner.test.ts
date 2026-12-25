import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CostApprovalLog } from '../../packages/platform/server/agent/costApprovalLog';
import {
  buildToolArguments,
  McpProvisioner,
  OFFICIAL_GCP_MCP_ENDPOINTS,
  resolveGcpMcpEndpoint,
} from '../../packages/platform/server/mcp/provisioner';

describe('McpProvisioner official Google Cloud MCP endpoints', () => {
  it('maps major GCP services to official remote MCP endpoints', () => {
    assert.equal(resolveGcpMcpEndpoint('cloud_sql_postgres'), 'https://sqladmin.googleapis.com/mcp');
    assert.equal(resolveGcpMcpEndpoint('memorystore_redis'), 'https://redis.googleapis.com/mcp');
    assert.equal(resolveGcpMcpEndpoint('firestore_native'), 'https://firestore.googleapis.com/mcp');
    assert.equal(resolveGcpMcpEndpoint('cloud_storage_bucket'), 'https://storage.googleapis.com/mcp');
    assert.equal(resolveGcpMcpEndpoint('bigquery_dataset'), 'https://bigquery.googleapis.com/mcp');
    assert.equal(resolveGcpMcpEndpoint('pubsub_topic'), 'https://pubsub.googleapis.com/mcp');
    assert.equal(resolveGcpMcpEndpoint('spanner'), 'https://spanner.googleapis.com/mcp');
    assert.equal(resolveGcpMcpEndpoint('alloydb'), 'https://alloydb.googleapis.com/mcp');
    assert.equal(resolveGcpMcpEndpoint('compute_engine'), 'https://compute.googleapis.com/mcp');
    assert.equal(resolveGcpMcpEndpoint('cloud_run'), 'https://run.googleapis.com/mcp');
    assert.ok(Object.keys(OFFICIAL_GCP_MCP_ENDPOINTS).length >= 10);
  });

  it('requires valid HMAC approval before dispatching', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-mcp-'));
    try {
      const log = new CostApprovalLog(tmpDir, 'test-secret');
      const provisioner = new McpProvisioner(log);

      await assert.rejects(
        () =>
          provisioner.provisionApprovedResource('brf_1', {
            id: 'c1',
            resourceKind: 'memorystore_redis',
            spec: 'Basic 1GB',
            estimatedMonthlyUsd: 35,
          }),
        /COST_APPROVAL_REQUIRED/
      );

      const entry = await log.appendApproval({
        briefId: 'brf_1',
        resourceKind: 'memorystore_redis',
        spec: 'Basic 1GB',
        estimatedMonthlyUsd: 35,
      });

      const res = await provisioner.provisionApprovedResource('brf_1', {
        id: 'c1',
        resourceKind: 'memorystore_redis',
        spec: 'Basic 1GB',
        estimatedMonthlyUsd: 35,
        approvalId: entry.approvalId,
      });

      assert.equal(res.endpoint, 'https://redis.googleapis.com/mcp');
      assert.equal(res.status, 'SIMULATED');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('populates Firestore create_database defaults using deployment region', () => {
    const args = buildToolArguments(
      {
        name: 'create_database',
        inputSchema: {
          properties: { parent: {}, databaseId: {}, database: {} },
          required: ['parent', 'databaseId', 'database'],
        },
      },
      'firestore_native',
      'storefront catalog',
      'sb-test-518816',
      'us-central1'
    );

    assert.equal(args.parent, 'projects/sb-test-518816');
    assert.equal(args.databaseId, 'site-db-storefront-catalog');
    assert.deepEqual(args.database, {
      type: 'FIRESTORE_NATIVE',
      locationId: 'us-central1',
    });
  });
});
