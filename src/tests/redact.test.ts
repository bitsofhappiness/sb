import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  redactObject,
  redactText,
  registerSecretForRedaction,
} from '../../packages/platform/server/redact';

describe('redact', () => {
  it('redacts GitHub tokens, Argon2 hashes, and registered secrets', () => {
    registerSecretForRedaction('my-super-secret-value-123');
    const raw =
      'token=github_pat_1234567890abcdefghij hash=$argon2id$v=19$m=65536,t=3,p=4$abc$def custom=my-super-secret-value-123';
    const cleaned = redactText(raw);
    assert.equal(cleaned.includes('github_pat_'), false);
    assert.equal(cleaned.includes('$argon2id$'), false);
    assert.equal(cleaned.includes('my-super-secret-value-123'), false);
  });

  it('redacts sensitive object keys recursively', () => {
    const out = redactObject({
      repoUrl: 'https://github.com/org/repo',
      gitToken: 'secret-token',
      nested: { newPassword: 'my-password-123' },
    });
    assert.equal(out.repoUrl, 'https://github.com/org/repo');
    assert.equal(out.gitToken, '[REDACTED]');
    assert.equal(out.nested.newPassword, '[REDACTED]');
  });
});
