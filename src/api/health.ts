import type { FastifyInstance } from 'fastify';
import modeConfig from '../mode.json';

export async function registerHealthApi(app: FastifyInstance): Promise<void> {
  app.get('/api/health', async () => {
    return {
      status: 'ok',
      mode: modeConfig.mode,
      timestamp: new Date().toISOString(),
    };
  });
}
