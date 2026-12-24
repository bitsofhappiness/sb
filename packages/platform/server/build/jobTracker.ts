import crypto from 'node:crypto';
import type { BuildJob, JobLogEvent, JobPhase } from '../types';
import { ISecretStore, SECRET_NAMES } from '../secrets/secretStore';
import { redactText } from '../redact';

type JobListener = (event: JobLogEvent) => void;

const TERMINAL_PHASES: ReadonlySet<JobPhase> = new Set([
  'READY_FOR_PREVIEW',
  'FAILED',
  'INTERRUPTED',
]);

export const HEARTBEAT_INTERVAL_MS = 10_000;
export const INTERRUPTED_THRESHOLD_MS = 60_000;

export class JobTracker {
  private jobs = new Map<string, BuildJob>();
  private listeners = new Map<string, Set<JobListener>>();
  private heartbeats = new Map<string, NodeJS.Timeout>();

  constructor(private readonly secretStore?: ISecretStore) {}

  createJob(briefId: string, summary?: string): BuildJob {
    const jobId = `job_${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const job: BuildJob = {
      jobId,
      briefId,
      branch: `ai/build-${jobId}`,
      phase: 'QUEUED',
      heartbeatAt: Date.now(),
      createdAt: now,
      updatedAt: now,
      summary,
      events: [],
    };
    this.jobs.set(jobId, job);
    this.startHeartbeat(jobId);
    this.emit(jobId, 'QUEUED', `Job ${jobId} queued for branch ${job.branch}`);
    return job;
  }

  private startHeartbeat(jobId: string): void {
    this.stopHeartbeat(jobId);
    const timer = setInterval(() => {
      const job = this.jobs.get(jobId);
      if (!job || TERMINAL_PHASES.has(job.phase)) {
        this.stopHeartbeat(jobId);
        return;
      }
      job.heartbeatAt = Date.now();
      job.updatedAt = new Date().toISOString();
    }, HEARTBEAT_INTERVAL_MS);
    timer.unref?.();
    this.heartbeats.set(jobId, timer);
  }

  private stopHeartbeat(jobId: string): void {
    const existing = this.heartbeats.get(jobId);
    if (existing) {
      clearInterval(existing);
      this.heartbeats.delete(jobId);
    }
  }

  emit(
    jobId: string,
    phase: JobPhase,
    log: string,
    extra?: Partial<Pick<JobLogEvent, 'previewUrl' | 'revisionName' | 'branch' | 'error'>>
  ): void {
    const job = this.jobs.get(jobId);
    if (!job) return;

    const cleanLog = redactText(log);
    const event: JobLogEvent = {
      timestamp: new Date().toISOString(),
      phase,
      log: cleanLog,
      branch: extra?.branch ?? job.branch,
      previewUrl: extra?.previewUrl,
      revisionName: extra?.revisionName,
      error: extra?.error ? redactText(extra.error) : undefined,
    };

    job.phase = phase;
    job.heartbeatAt = Date.now();
    job.updatedAt = event.timestamp;
    if (extra?.previewUrl) job.previewUrl = extra.previewUrl;
    if (extra?.revisionName) job.revisionName = extra.revisionName;
    if (extra?.error) job.error = redactText(extra.error);
    job.events.push(event);

    if (TERMINAL_PHASES.has(phase)) {
      this.stopHeartbeat(jobId);
    }

    const subs = this.listeners.get(jobId);
    if (subs) {
      for (const listener of subs) {
        listener(event);
      }
    }
  }

  markCommit(jobId: string, sha: string): void {
    const job = this.jobs.get(jobId);
    if (job) {
      job.commitSha = sha;
      job.updatedAt = new Date().toISOString();
    }
  }

  async recordLastCommit(sha: string, revisionName: string): Promise<void> {
    if (!this.secretStore) return;
    await this.secretStore.putNewVersion(
      SECRET_NAMES.LAST_COMMIT,
      JSON.stringify({ sha, revisionName, updatedAt: new Date().toISOString() })
    );
  }

  sweepInterrupted(now: number = Date.now()): BuildJob[] {
    const marked: BuildJob[] = [];
    for (const job of this.jobs.values()) {
      if (TERMINAL_PHASES.has(job.phase)) continue;
      if (now - job.heartbeatAt > INTERRUPTED_THRESHOLD_MS) {
        this.emit(job.jobId, 'INTERRUPTED', 'Job heartbeat expired; marked INTERRUPTED.');
        marked.push(job);
      }
    }
    return marked;
  }

  getJob(jobId: string): BuildJob | undefined {
    this.sweepInterrupted();
    return this.jobs.get(jobId);
  }

  listJobs(): BuildJob[] {
    this.sweepInterrupted();
    return Array.from(this.jobs.values()).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt)
    );
  }

  resumeJob(jobId: string): BuildJob | undefined {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    this.startHeartbeat(jobId);
    this.emit(jobId, 'CODING', `Resuming job ${jobId} from branch ${job.branch}`);
    return job;
  }

  subscribe(jobId: string, listener: JobListener): () => void {
    let set = this.listeners.get(jobId);
    if (!set) {
      set = new Set();
      this.listeners.set(jobId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }
}
