import { GoogleAuth } from 'google-auth-library';
import type { BuildBriefCostAction } from '../types';
import type { CostApprovalLog } from '../agent/costApprovalLog';
import { redactText } from '../redact';

const BLOCKED_ROLES: ReadonlySet<string> = new Set([
  'roles/owner',
  'roles/editor',
  'roles/resourcemanager.projectIamAdmin',
  'roles/iam.securityAdmin',
]);

interface IamBinding {
  role: string;
  members: string[];
}

interface IamPolicy {
  version?: number;
  etag?: string;
  bindings?: IamBinding[];
}

export interface IamGrantResult {
  granted: string[];
  alreadyBound: string[];
  simulated: boolean;
}

/**
 * Approval-gated IAM role granter for dynamic resource provisioning.
 * Refuses to grant any role unless the user explicitly approved the BuildBrief cost action
 * and its HMAC signature is verified in .ai/cost-approvals.jsonl.
 */
export class IamGranter {
  private readonly auth: GoogleAuth;

  constructor(private readonly approvalLog: CostApprovalLog) {
    this.auth = new GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    });
  }

  async ensureApprovedRoles(
    briefId: string,
    action: BuildBriefCostAction
  ): Promise<IamGrantResult> {
    const roles = (action.requiredRoles ?? []).map((r) => r.trim()).filter(Boolean);
    if (roles.length === 0) {
      return { granted: [], alreadyBound: [], simulated: !process.env.GOOGLE_CLOUD_PROJECT };
    }

    for (const role of roles) {
      if (BLOCKED_ROLES.has(role)) {
        throw new Error(
          `IAM_POLICY_VIOLATION: Role ${role} cannot be granted dynamically via chat.`
        );
      }
      if (!/^roles\/[a-z0-9._-]+$/i.test(role)) {
        throw new Error(`IAM_INVALID_ROLE: Invalid role name: ${role}`);
      }
    }

    if (!action.approvalId) {
      throw new Error(
        `IAM_APPROVAL_REQUIRED: Cannot grant IAM roles (${roles.join(', ')}) without explicit approval.`
      );
    }

    const valid = await this.approvalLog.hasValidApproval(briefId, action.approvalId);
    if (!valid) {
      throw new Error(
        `IAM_APPROVAL_INVALID: Signature verification failed for ${action.approvalId}.`
      );
    }

    const projectId = process.env.GOOGLE_CLOUD_PROJECT;
    if (!projectId) {
      return { granted: roles, alreadyBound: [], simulated: true };
    }

    const saEmail =
      process.env.SERVICE_ACCOUNT_EMAIL ??
      `site-builder-sa@${projectId}.iam.gserviceaccount.com`;
    const member = `serviceAccount:${saEmail}`;

    const client = await this.auth.getClient();
    const tokenResp = await client.getAccessToken();
    const token = typeof tokenResp === 'string' ? tokenResp : tokenResp?.token;
    if (!token) {
      throw new Error('IAM_AUTH_ERROR: Unable to acquire access token from ADC.');
    }

    const baseUrl = `https://cloudresourcemanager.googleapis.com/v1/projects/${projectId}`;
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };

    const getRes = await fetch(`${baseUrl}:getIamPolicy`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    if (!getRes.ok) {
      const errText = await getRes.text().catch(() => '');
      throw new Error(`IAM_GET_ERROR (${getRes.status}): ${redactText(errText)}`);
    }

    const policy = (await getRes.json()) as IamPolicy;
    const bindings: IamBinding[] = policy.bindings ? [...policy.bindings] : [];
    const granted: string[] = [];
    const alreadyBound: string[] = [];

    for (const role of roles) {
      const existing = bindings.find((b) => b.role === role);
      if (existing?.members?.includes(member)) {
        alreadyBound.push(role);
        continue;
      }
      if (existing) {
        existing.members = [...existing.members, member];
      } else {
        bindings.push({ role, members: [member] });
      }
      granted.push(role);
    }

    if (granted.length === 0) {
      return { granted, alreadyBound, simulated: false };
    }

    const setRes = await fetch(`${baseUrl}:setIamPolicy`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        policy: {
          ...policy,
          bindings,
        },
      }),
    });
    if (!setRes.ok) {
      const errText = await setRes.text().catch(() => '');
      throw new Error(`IAM_SET_ERROR (${setRes.status}): ${redactText(errText)}`);
    }

    return { granted, alreadyBound, simulated: false };
  }
}
