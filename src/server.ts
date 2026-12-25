import Fastify from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import { config } from './config.js';
import { connectDbs } from './db.js';
import { authRoutes } from './routes/auth.js';
import { adminRoutes } from './routes/admin.js';

async function main() {
  const app = Fastify({ logger: true, trustProxy: true });

  await app.register(cookie);
  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin) return cb(null, true);
      if (config.allowedOrigins.includes(origin) || origin.endsWith('.nebron.live')) {
        return cb(null, true);
      }
      return cb(new Error('CORS not allowed'), false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
  });

  app.get('/health', async () => ({
    status: 'ok',
    service: 'nebron-admin-api',
    timestamp: new Date().toISOString(),
  }));

  await connectDbs();

  await app.register(authRoutes);
  await app.register(adminRoutes);

  await app.listen({ port: config.port, host: '0.0.0.0' });
  app.log.info(`nebron-admin-api listening on :${config.port}`);
}

main().catch((err) => {
  console.error('Failed to start admin-api:', err);
  process.exit(1);
});
