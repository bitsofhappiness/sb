import type { FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import path from 'node:path';
import modeConfig from './mode.json';
import { renderHomePage } from './pages/home';
import { registerHealthApi } from './api/health';

export async function registerAppRoutes(app: FastifyInstance): Promise<void> {
  await registerHealthApi(app);

  if (modeConfig.mode !== 'api-only') {
    const publicDir = path.join(process.cwd(), 'src', 'public');
    await app.register(fastifyStatic, {
      root: publicDir,
      prefix: '/public/',
      decorateReply: false,
    });

    app.get('/', async (_req, reply) => {
      return reply.type('text/html; charset=utf-8').send(renderHomePage());
    });
  }
}
