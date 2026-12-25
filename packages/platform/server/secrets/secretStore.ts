import { SecretManagerServiceClient } from '@google-cloud/secret-manager';
import { registerSecretForRedaction } from '../redact';

export const SECRET_NAMES = {
  ADMIN_HASH: 'site-builder-admin-hash',
  BOOTSTRAP_HASH: 'site-builder-bootstrap-hash',
  GIT_TOKEN: 'site-builder-git-token',
  REPO_CONFIG: 'site-builder-repo-config',
  LAST_COMMIT: 'site-builder-last-commit',
  COST_SIGNING_SECRET: 'site-builder-cost-signing-secret',
  GEMINI_API_KEY: 'site-builder-gemini-api-key',
} as const;

export interface ISecretStore {
  getLatest(secretId: string, bypassCache?: boolean): Promise<string | null>;
  putNewVersion(secretId: string, value: string): Promise<void>;
  evict(secretId: string): void;
}

interface CacheEntry {
  value: string;
  expiresAt: number;
}

export class SecretStore implements ISecretStore {
  private client: SecretManagerServiceClient;
  private cache = new Map<string, CacheEntry>();

  constructor(
    private readonly projectId: string,
    private readonly ttlMs: number = 20_000,
    client?: SecretManagerServiceClient
  ) {
    this.client = client ?? new SecretManagerServiceClient();
  }

  async getLatest(secretId: string, bypassCache = false): Promise<string | null> {
    const now = Date.now();
    const cached = this.cache.get(secretId);

    if (!bypassCache && cached && cached.expiresAt > now) {
      return cached.value;
    }

    const name = `projects/${this.projectId}/secrets/${secretId}/versions/latest`;
    try {
      const [version] = await this.client.accessSecretVersion({ name });
      const value = version.payload?.data?.toString('utf8') ?? '';
      if (secretId.includes('token') || secretId.includes('hash') || secretId.includes('secret')) {
        registerSecretForRedaction(value);
      }
      this.cache.set(secretId, { value, expiresAt: now + this.ttlMs });
      return value;
    } catch (err: any) {
      if (err?.code === 5 || err?.code === 9) {
        return null;
      }
      throw err;
    }
  }

  async putNewVersion(secretId: string, value: string): Promise<void> {
    const parent = `projects/${this.projectId}/secrets/${secretId}`;
    try {
      await this.client.createSecret({
        parent: `projects/${this.projectId}`,
        secretId,
        secret: { replication: { automatic: {} } },
      });
    } catch (err: any) {
      if (err?.code !== 6) {
        throw err;
      }
    }

    await this.client.addSecretVersion({
      parent,
      payload: { data: Buffer.from(value, 'utf8') },
    });

    if (secretId.includes('token') || secretId.includes('hash') || secretId.includes('secret')) {
      registerSecretForRedaction(value);
    }
    this.cache.set(secretId, { value, expiresAt: Date.now() + this.ttlMs });
  }

  evict(secretId: string): void {
    this.cache.delete(secretId);
  }
}

export class InMemorySecretStore implements ISecretStore {
  private store = new Map<string, string>();

  async getLatest(secretId: string): Promise<string | null> {
    return this.store.get(secretId) ?? null;
  }

  async putNewVersion(secretId: string, value: string): Promise<void> {
    if (secretId.includes('token') || secretId.includes('hash') || secretId.includes('secret')) {
      registerSecretForRedaction(value);
    }
    this.store.set(secretId, value);
  }

  evict(_secretId: string): void {
    // No separate cache layer in memory implementation.
  }
}
