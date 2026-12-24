import argon2 from 'argon2';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ISecretStore, SECRET_NAMES } from '../secrets/secretStore';

export async function hashPassword(plain: string): Promise<string> {
  return argon2.hash(plain, { type: argon2.argon2id });
}

export function extractBasicPassword(authHeader: string | undefined): string | null {
  if (!authHeader || !authHeader.startsWith('Basic ')) {
    return null;
  }
  const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
  const separatorIdx = decoded.indexOf(':');
  return separatorIdx >= 0 ? decoded.slice(separatorIdx + 1) : decoded;
}

export function registerBasicAuth(secretStore: ISecretStore) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const password = extractBasicPassword(req.headers.authorization);
    if (password === null) {
      reply.header('WWW-Authenticate', 'Basic realm="AI Site Builder Platform"');
      return reply.code(401).send({ error: 'AUTHENTICATION_REQUIRED' });
    }

    let targetHash = await secretStore.getLatest(SECRET_NAMES.ADMIN_HASH);
    let isBootstrapActive = false;

    if (!targetHash) {
      targetHash = await secretStore.getLatest(SECRET_NAMES.BOOTSTRAP_HASH);
      isBootstrapActive = true;
    }

    if (!targetHash) {
      reply.header('WWW-Authenticate', 'Basic realm="AI Site Builder Platform"');
      return reply.code(401).send({ error: 'AUTH_NOT_CONFIGURED' });
    }

    let valid = false;
    try {
      valid = await argon2.verify(targetHash, password);
    } catch {
      valid = false;
    }

    if (!valid) {
      reply.header('WWW-Authenticate', 'Basic realm="AI Site Builder Platform"');
      return reply.code(401).send({ error: 'INVALID_CREDENTIALS' });
    }

    const requestPath = req.url.split('?')[0];
    const isPasswordEndpoint = requestPath === '/__api/platform/settings/password';
    if (isBootstrapActive && !isPasswordEndpoint && req.method !== 'GET') {
      return reply.code(403).send({
        error: 'PASSWORD_ROTATION_REQUIRED',
        message: 'Platform actions locked until the deployment password is rotated.',
      });
    }
  };
}
