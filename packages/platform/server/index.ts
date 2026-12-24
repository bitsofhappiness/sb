import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildServer } from './router';
import { hashPassword } from './auth/basicAuth';
import { InMemorySecretStore, SECRET_NAMES, SecretStore } from './secrets/secretStore';

async function loadCustomerRoutes(): Promise<
  ((app: FastifyInstance) => Promise<void> | void) | undefined
> {
  try {
    const mod = (await import(path.join(process.cwd(), 'dist', 'src', 'app.js'))) as {
      registerAppRoutes?: (app: FastifyInstance) => Promise<void> | void;
    };
    return mod.registerAppRoutes;
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  const projectId = process.env.GOOGLE_CLOUD_PROJECT;
  const port = Number(process.env.PORT ?? 8080);

  const secretStore = projectId ? new SecretStore(projectId) : new InMemorySecretStore();

  if (!projectId) {
    const devPassword = process.env.LOCAL_ADMIN_PASSWORD ?? 'local-dev-admin';
    const existing = await secretStore.getLatest(SECRET_NAMES.BOOTSTRAP_HASH);
    if (!existing) {
      await secretStore.putNewVersion(SECRET_NAMES.BOOTSTRAP_HASH, await hashPassword(devPassword));
      console.log(
        `[local-dev] No GOOGLE_CLOUD_PROJECT set. Using in-memory secrets. Admin URL: http://localhost:${port}/__admin (password: ${devPassword})`
      );
    }
  }

  const registerAppRoutes = await loadCustomerRoutes();
  const app = await buildServer({ secretStore, registerAppRoutes });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      process.exit(130);
    }
    shuttingDown = true;
    app.log.info({ signal }, 'Shutting down gracefully...');

    const forceTimer = setTimeout(() => {
      app.log.warn('Forcing exit after shutdown timeout.');
      process.exit(0);
    }, 2000);
    forceTimer.unref();

    app.server.closeAllConnections?.();
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ port, host: '0.0.0.0' });
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Fatal startup error:', err);
    process.exit(1);
  });
}
