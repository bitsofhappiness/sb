const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /github_pat_[A-Za-z0-9_]{16,}/g,
  /gh[pousr]_[A-Za-z0-9]{16,}/g,
  /AIza[A-Za-z0-9_-]{20,}/g,
  /\$argon2(?:id|i|d)\$[^\s"'`]+/g,
  /Basic\s+[A-Za-z0-9+/=]{8,}/gi,
  /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
];

const registeredSecrets = new Set<string>();

export function registerSecretForRedaction(secret: string | null | undefined): void {
  if (secret && secret.length >= 6) {
    registeredSecrets.add(secret);
  }
}

export function redactText(input: string): string {
  let output = input;
  for (const secret of registeredSecrets) {
    if (output.includes(secret)) {
      output = output.split(secret).join('[REDACTED]');
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, '[REDACTED]');
  }
  return output;
}

export function redactObject<T>(value: T): T {
  if (typeof value === 'string') {
    return redactText(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item)) as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      const lowerKey = key.toLowerCase();
      if (
        lowerKey.includes('token') ||
        lowerKey.includes('password') ||
        lowerKey.includes('secret') ||
        lowerKey.includes('apikey') ||
        lowerKey.includes('api_key') ||
        lowerKey === 'authorization'
      ) {
        out[key] = typeof val === 'string' && val.length > 0 ? '[REDACTED]' : val;
      } else {
        out[key] = redactObject(val);
      }
    }
    return out as T;
  }
  return value;
}
