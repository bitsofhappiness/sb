import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import type { CostApprovalEntry } from '../types';

export class CostApprovalLog {
  private readonly filePath: string;

  constructor(
    repoRoot: string,
    private readonly signingSecret: string
  ) {
    this.filePath = path.join(repoRoot, '.ai', 'cost-approvals.jsonl');
  }

  get path(): string {
    return this.filePath;
  }

  private calculateHmac(entry: Omit<CostApprovalEntry, 'sha256'>): string {
    const canonical = JSON.stringify({
      approvalId: entry.approvalId,
      briefId: entry.briefId,
      resourceKind: entry.resourceKind,
      spec: entry.spec,
      estimatedMonthlyUsd: entry.estimatedMonthlyUsd,
      requiredRoles: entry.requiredRoles ?? [],
      approvedAt: entry.approvedAt,
    });
    return crypto
      .createHmac('sha256', this.signingSecret)
      .update(canonical)
      .digest('hex');
  }

  async appendApproval(
    input: Omit<CostApprovalEntry, 'approvalId' | 'approvedAt' | 'sha256'>
  ): Promise<CostApprovalEntry> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });

    const baseData: Omit<CostApprovalEntry, 'sha256'> = {
      approvalId: `apr_${crypto.randomUUID().slice(0, 8)}`,
      briefId: input.briefId,
      resourceKind: input.resourceKind,
      spec: input.spec,
      estimatedMonthlyUsd: input.estimatedMonthlyUsd,
      requiredRoles: input.requiredRoles ?? [],
      approvedAt: new Date().toISOString(),
    };

    const entry: CostApprovalEntry = {
      ...baseData,
      sha256: this.calculateHmac(baseData),
    };

    await fs.appendFile(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8');
    return entry;
  }

  async listEntries(): Promise<CostApprovalEntry[]> {
    try {
      const content = await fs.readFile(this.filePath, 'utf8');
      return content
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line) as CostApprovalEntry);
    } catch {
      return [];
    }
  }

  async hasValidApproval(briefId: string, approvalId: string): Promise<boolean> {
    const entries = await this.listEntries();
    return entries.some((parsed) => {
      if (parsed.briefId !== briefId || parsed.approvalId !== approvalId) {
        return false;
      }
      const { sha256, ...unsigned } = parsed;
      const expected = this.calculateHmac(unsigned);
      const a = Buffer.from(expected, 'hex');
      const b = Buffer.from(sha256, 'hex');
      if (a.length !== b.length) {
        return false;
      }
      return crypto.timingSafeEqual(a, b);
    });
  }
}
