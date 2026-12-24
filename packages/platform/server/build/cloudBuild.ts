import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { CloudBuildClient } from '@google-cloud/cloudbuild';
import { ServicesClient } from '@google-cloud/run';
import { Storage } from '@google-cloud/storage';

const execFileAsync = promisify(execFile);

export interface DeployPreviewResult {
  revisionName: string;
  previewUrl: string;
  imageUri: string;
}

export class CloudBuildDeployer {
  private readonly projectId: string | undefined;
  private readonly region: string;
  private readonly serviceName: string;
  private readonly artifactRepo: string;
  private readonly stagingBucket: string | undefined;

  constructor(options?: {
    projectId?: string;
    region?: string;
    serviceName?: string;
    artifactRepo?: string;
    stagingBucket?: string;
  }) {
    this.projectId = options?.projectId ?? process.env.GOOGLE_CLOUD_PROJECT;
    this.region = options?.region ?? process.env.CLOUD_RUN_REGION ?? 'us-central1';
    this.serviceName = options?.serviceName ?? process.env.SERVICE_NAME ?? 'ai-site-builder';
    this.artifactRepo =
      options?.artifactRepo ?? process.env.ARTIFACT_REGISTRY_REPO ?? 'cloud-run-source-deploy';
    this.stagingBucket =
      options?.stagingBucket ??
      process.env.BUILD_STAGING_BUCKET ??
      (this.projectId ? `${this.projectId}-site-builder-builds` : undefined);
  }

  isConfigured(): boolean {
    return Boolean(this.projectId);
  }

  private async ensureStagingBucket(storage: Storage, bucketName: string): Promise<void> {
    const bucket = storage.bucket(bucketName);
    const [exists] = await bucket.exists();
    if (!exists) {
      await storage.createBucket(bucketName, {
        location: this.region,
        uniformBucketLevelAccess: { enabled: true },
      });
    }
  }

  private async archiveAndUploadWorkspace(
    workspaceDir: string,
    objectName: string,
    onLog?: (msg: string) => void
  ): Promise<{ bucket: string; object: string }> {
    if (!this.stagingBucket) {
      throw new Error('BUILD_STAGING_BUCKET_MISSING: GOOGLE_CLOUD_PROJECT is required.');
    }
    const storage = new Storage({ projectId: this.projectId });
    await this.ensureStagingBucket(storage, this.stagingBucket);

    const tmpTar = path.join(os.tmpdir(), `${path.basename(objectName)}`);
    try {
      await execFileAsync(
        'tar',
        [
          '--exclude=node_modules',
          '--exclude=dist',
          '--exclude=.git',
          '-czf',
          tmpTar,
          '-C',
          workspaceDir,
          '.',
        ],
        { maxBuffer: 10 * 1024 * 1024 }
      );
      onLog?.(`Uploading build context to gs://${this.stagingBucket}/${objectName}...`);
      await storage.bucket(this.stagingBucket).upload(tmpTar, {
        destination: objectName,
        contentType: 'application/gzip',
      });
      return { bucket: this.stagingBucket, object: objectName };
    } finally {
      await fs.rm(tmpTar, { force: true }).catch(() => {});
    }
  }

  async buildAndDeployPreview(params: {
    jobId: string;
    repoUrl: string;
    branch: string;
    workspaceDir?: string;
    onLog?: (msg: string) => void;
  }): Promise<DeployPreviewResult> {
    const tag = `preview-${params.jobId.replace(/[^a-z0-9-]/gi, '').toLowerCase()}`.slice(0, 63);

    if (!this.projectId) {
      params.onLog?.(
        'Local mode (GOOGLE_CLOUD_PROJECT unset): simulating Cloud Build and preview deployment.'
      );
      return {
        revisionName: `${this.serviceName}-${tag}`,
        previewUrl: `http://localhost:${process.env.PORT ?? 8080}/?preview=${tag}`,
        imageUri: `local/${this.serviceName}:${tag}`,
      };
    }

    const imageUri = `${this.region}-docker.pkg.dev/${this.projectId}/${this.artifactRepo}/${this.serviceName}:${tag}`;
    const buildClient = new CloudBuildClient();

    // Prefer uploading the verified workspace tarball to GCS so private GitHub repos build
    // without requiring a separate Cloud Build GitHub App connection.
    const source = params.workspaceDir
      ? {
          storageSource: await this.archiveAndUploadWorkspace(
            params.workspaceDir,
            `builds/${params.jobId}.tar.gz`,
            params.onLog
          ),
        }
      : {
          gitSource: {
            url: params.repoUrl,
            revision: params.branch,
          },
        };

    params.onLog?.(`Dispatching Cloud Build for ${params.branch} -> ${imageUri}`);
    const [operation] = await buildClient.createBuild({
      projectId: this.projectId,
      build: {
        source,
        steps: [
          // Layer 3: Protected-Zone Boundary Assertion inside Cloud Build
          {
            name: 'gcr.io/cloud-builders/git',
            entrypoint: 'bash',
            args: [
              '-c',
              [
                'set -euo pipefail',
                'if [ -d .git ]; then',
                '  git fetch origin main --depth=1 || true',
                '  CHANGED=$(git diff --name-only origin/main...HEAD || true)',
                '  if echo "$CHANGED" | grep -E "^(packages/platform/|\\.ai/cost-approvals\\.jsonl$|\\.github/workflows/|Dockerfile$|app\\.json$|deploy\\.sh$|\\.agentignore$)"; then',
                '    echo "PROTECTED_ZONE_VIOLATION detected in Cloud Build!"',
                '    exit 1',
                '  fi',
                'fi',
              ].join('\n'),
            ],
          },
          {
            name: 'gcr.io/cloud-builders/docker',
            args: ['build', '-t', imageUri, '.'],
          },
        ],
        images: [imageUri],
        options: {
          logging: 'CLOUD_LOGGING_ONLY',
        },
      },
    });

    await operation.promise();
    params.onLog?.(`Cloud Build succeeded. Deploying --no-traffic revision ${tag}...`);

    const runClient = new ServicesClient();
    const servicePath = runClient.servicePath(this.projectId, this.region, this.serviceName);
    const [service] = await runClient.getService({ name: servicePath });

    const revisionName = `${this.serviceName}-${tag}`;
    const existingTraffic = (service.traffic ?? []).filter((t) => t.tag !== tag);
    const nextService = {
      ...service,
      template: {
        ...service.template,
        revision: revisionName,
        timeout: { seconds: 3600 },
        containers: (service.template?.containers ?? []).map((c, idx) =>
          idx === 0 ? { ...c, image: imageUri } : c
        ),
      },
      traffic: [
        ...existingTraffic,
        {
          type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION' as const,
          revision: revisionName,
          percent: 0,
          tag,
        },
      ],
    };

    const [updateOp] = await runClient.updateService({ service: nextService });
    const [updated] = await updateOp.promise();

    const taggedStatus = (updated.trafficStatuses ?? []).find((t) => t.tag === tag);
    const previewUrl = taggedStatus?.uri ?? updated.uri ?? '';

    return {
      revisionName,
      previewUrl,
      imageUri,
    };
  }

  async promoteRevision(revisionName: string): Promise<{ liveUrl: string }> {
    if (!this.projectId) {
      return { liveUrl: `http://localhost:${process.env.PORT ?? 8080}/` };
    }

    const runClient = new ServicesClient();
    const servicePath = runClient.servicePath(this.projectId, this.region, this.serviceName);
    const [service] = await runClient.getService({ name: servicePath });

    const [updateOp] = await runClient.updateService({
      service: {
        ...service,
        traffic: [
          {
            type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION' as const,
            revision: revisionName,
            percent: 100,
          },
        ],
      },
    });
    const [updated] = await updateOp.promise();
    return { liveUrl: updated.uri ?? '' };
  }
}
