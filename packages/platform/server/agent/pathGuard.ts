import path from 'node:path';

export const LOCKED_PATTERNS: ReadonlyArray<RegExp> = [
  /^packages\/platform(\/|$)/,
  /^\.ai\/cost-approvals\.jsonl$/,
  /^\.github\/workflows(\/|$)/,
  /^Dockerfile$/,
  /^app\.json$/,
  /^deploy\.sh$/,
  /^\.agentignore$/,
];

export function normalizeRepoPath(relativePath: string): string {
  const unixPath = relativePath.replaceAll('\\', '/');
  const normalized = path.posix.normalize(unixPath).replace(/^\/+/, '');
  return normalized;
}

export function isProtectedPath(relativePath: string): boolean {
  const normalized = normalizeRepoPath(relativePath);
  if (normalized === '' || normalized === '.') {
    return false;
  }
  if (normalized.startsWith('..') || normalized.includes('/../')) {
    return true;
  }
  return LOCKED_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function assertWritablePath(workspaceRoot: string, relativePath: string): string {
  if (path.isAbsolute(relativePath)) {
    throw new Error(`SECURITY_VIOLATION: Absolute path rejected: ${relativePath}`);
  }
  const normalized = normalizeRepoPath(relativePath);

  if (!normalized || normalized === '.' || normalized.startsWith('..')) {
    throw new Error(`SECURITY_VIOLATION: Directory traversal rejected: ${relativePath}`);
  }

  for (const pattern of LOCKED_PATTERNS) {
    if (pattern.test(normalized)) {
      throw new Error(`PROTECTED_ZONE_VIOLATION: Unauthorized write to locked path: ${normalized}`);
    }
  }

  const resolvedRoot = path.resolve(workspaceRoot);
  const resolvedTarget = path.resolve(resolvedRoot, normalized);
  if (
    resolvedTarget !== resolvedRoot &&
    !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)
  ) {
    throw new Error(`SECURITY_VIOLATION: Resolved path escapes workspace: ${relativePath}`);
  }

  return resolvedTarget;
}

export function assertDiffOutsideProtectedZone(changedFiles: ReadonlyArray<string>): void {
  const violations = changedFiles
    .map((f) => f.trim())
    .filter(Boolean)
    .filter((f) => isProtectedPath(f));

  if (violations.length > 0) {
    throw new Error(
      `PROTECTED_ZONE_VIOLATION: Diff modifies protected files: ${violations.join(', ')}`
    );
  }
}
