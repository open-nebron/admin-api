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

  // Public no-auth status feed backed by Uptime Kuma heartbeats (cached 5s)
  let statusCache: { expiresAt: number; payload: unknown } | null = null;
  app.get('/public/status', async (_request, reply) => {
    if (statusCache && Date.now() < statusCache.expiresAt) {
      return reply.send(statusCache.payload);
    }

    try {
      const [metaRes, hbRes] = await Promise.all([
        fetch(`${config.uptimeKumaUrl}/api/status-page/default`, {
          signal: AbortSignal.timeout(4000),
        }),
        fetch(`${config.uptimeKumaUrl}/api/status-page/heartbeat/default`, {
          signal: AbortSignal.timeout(4000),
        }),
      ]);

      if (!metaRes.ok || !hbRes.ok) {
        return reply.status(502).send({
          error: { code: 'status_unavailable', message: 'Status feed unavailable' },
        });
      }

      const meta = (await metaRes.json()) as {
        config?: { title?: string; description?: string; icon?: string; footerText?: string };
        publicGroupList?: Array<{
          id: number;
          name: string;
          monitorList?: Array<{ id: number; name: string; type?: string }>;
        }>;
      };
      const hb = (await hbRes.json()) as {
        heartbeatList?: Record<string, Array<{ status: number; time: string; msg?: string; ping?: number | null }>>;
        uptimeList?: Record<string, number>;
      };

      const hbList = hb.heartbeatList || {};
      const uptimeMap = hb.uptimeList || {};

      let totalMonitors = 0;
      let upMonitors = 0;
      const allPings: number[] = [];

      const groups = (meta.publicGroupList || []).map((g) => {
        const monitors = (g.monitorList || []).map((m) => {
          totalMonitors++;
          const beats = (hbList[String(m.id)] || []).slice(-50);
          const latest = beats[beats.length - 1];
          const status: 'up' | 'down' | 'pending' = !latest
            ? 'pending'
            : latest.status === 1
            ? 'up'
            : 'down';
          if (status === 'up') upMonitors++;

          const pings = beats
            .map((b) => (typeof b.ping === 'number' && b.ping >= 0 ? b.ping : null))
            .filter((p): p is number => p !== null);
          const currentPing = latest && typeof latest.ping === 'number' ? latest.ping : pings[pings.length - 1] ?? 0;
          const avgPing = pings.length ? Math.round(pings.reduce((a, b) => a + b, 0) / pings.length) : 0;
          const peakPing = pings.length ? Math.max(...pings) : 0;
          if (currentPing > 0) allPings.push(currentPing);

          const rawUptime24 = uptimeMap[`${m.id}_24`];
          const uptime24h =
            typeof rawUptime24 === 'number'
              ? Number((rawUptime24 * 100).toFixed(2))
              : beats.length > 0
              ? Number(((beats.filter((b) => b.status === 1).length / beats.length) * 100).toFixed(2))
              : 100;

          return {
            id: m.id,
            name: m.name,
            status,
            uptime24h,
            currentPing,
            avgPing,
            peakPing,
            heartbeats: beats.map((b) => ({
              status: b.status === 1 ? 'up' : 'down',
              time: b.time,
              ping: typeof b.ping === 'number' ? b.ping : 0,
            })),
          };
        });

        return { id: g.id, name: g.name, monitors };
      });

      const overallStatus =
        totalMonitors === 0
          ? 'operational'
          : upMonitors === totalMonitors
          ? 'operational'
          : upMonitors === 0
          ? 'outage'
          : 'degraded';

      const avgLatency = allPings.length
        ? Math.round(allPings.reduce((a, b) => a + b, 0) / allPings.length)
        : 0;

      const allUptimes = groups.flatMap((g) => g.monitors.map((m) => m.uptime24h));
      const overallUptime = allUptimes.length
        ? Number((allUptimes.reduce((a, b) => a + b, 0) / allUptimes.length).toFixed(2))
        : 100;

      const payload = {
        title: meta.config?.title || 'Nebron Status',
        description: meta.config?.description || 'Live operational status and uptime for all Nebron services & apps.',
        icon: meta.config?.icon || 'https://app.nebron.live/logo-icon.jpg',
        overallStatus,
        overallUptime,
        totalMonitors,
        upMonitors,
        avgLatency,
        updatedAt: new Date().toISOString(),
        groups,
      };

      statusCache = { expiresAt: Date.now() + 5000, payload };
      return reply.send(payload);
    } catch {
      return reply.status(502).send({
        error: { code: 'status_unavailable', message: 'Could not reach monitoring engine' },
      });
    }
  });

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
