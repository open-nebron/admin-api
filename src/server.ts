import Fastify from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import { config } from './config.js';
import { connectDbs } from './db.js';
import { authRoutes } from './routes/auth.js';
import { adminRoutes } from './routes/admin.js';
import { adminAdvancedRoutes, publicAnnouncementsRoutes } from './routes/admin-advanced.js';
import {
  PLATFORM_CONFIG_REDIS_KEY,
  compareSemver,
  mergeWithDefaults,
  resolveDesktopUpdate,
  type DesktopOs,
} from './platform-config.js';
import { PLAN_IDS, PREMIUM_PLANS_REDIS_KEY, mergePlanWithDefault } from './premium-plans.js';

async function main() {
  const app = Fastify({ logger: true, trustProxy: true });

  await app.register(cookie);
  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin) return cb(null, true);
      if (
        config.allowedOrigins.includes(origin) ||
        origin === 'https://nebron.live' ||
        origin === 'https://www.nebron.live' ||
        origin.endsWith('.nebron.live')
      ) {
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

  // Public no-auth status feed backed by Uptime Kuma heartbeats + MongoDB all-time archive
  const RANGE_MS: Record<string, number | null> = {
    '1h': 60 * 60 * 1000,
    '6h': 6 * 60 * 60 * 1000,
    '24h': 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000,
    '30d': 30 * 24 * 60 * 60 * 1000,
    '90d': 90 * 24 * 60 * 60 * 1000,
    '365d': 365 * 24 * 60 * 60 * 1000,
    all: null,
  };
  const statusCacheMap = new Map<string, { expiresAt: number; payload: unknown }>();
  let lastKumaMeta: {
    title: string;
    description: string;
    icon: string;
    groups: Array<{ id: number; name: string; monitors: Array<{ id: number; name: string }> }>;
  } | null = null;

  async function syncUptimeKumaHeartbeats() {
    try {
      const [metaRes, hbRes] = await Promise.all([
        fetch(`${config.uptimeKumaUrl}/api/status-page/default`, {
          signal: AbortSignal.timeout(4000),
        }),
        fetch(`${config.uptimeKumaUrl}/api/status-page/heartbeat/default`, {
          signal: AbortSignal.timeout(4000),
        }),
      ]);
      if (!metaRes.ok || !hbRes.ok) return;

      const meta = (await metaRes.json()) as {
        config?: { title?: string; description?: string; icon?: string };
        publicGroupList?: Array<{
          id: number;
          name: string;
          monitorList?: Array<{ id: number; name: string }>;
        }>;
      };
      const hb = (await hbRes.json()) as {
        heartbeatList?: Record<string, Array<{ status: number; time: string; ping?: number | null }>>;
      };

      lastKumaMeta = {
        title: meta.config?.title || 'Nebron Status',
        description: meta.config?.description || 'Live operational status and uptime for all Nebron services & apps.',
        icon: meta.config?.icon || 'https://app.nebron.live/logo-icon.jpg',
        groups: (meta.publicGroupList || []).map((g) => ({
          id: g.id,
          name: g.name,
          monitors: (g.monitorList || []).map((m) => ({ id: m.id, name: m.name })),
        })),
      };

      const { core } = await connectDbs();
      const col = core.collection('status_heartbeats');
      const ops: any[] = [];
      for (const [monitorIdStr, beats] of Object.entries(hb.heartbeatList || {})) {
        const monitorId = Number(monitorIdStr);
        if (!Number.isFinite(monitorId)) continue;
        for (const b of beats || []) {
          const iso = b.time.includes('T') ? b.time : `${b.time.replace(' ', 'T')}Z`;
          const at = new Date(iso);
          if (Number.isNaN(at.getTime())) continue;
          ops.push({
            updateOne: {
              filter: { monitorId, time: b.time },
              update: {
                $setOnInsert: {
                  monitorId,
                  time: b.time,
                  at,
                  status: b.status === 1 ? 1 : 0,
                  ping: typeof b.ping === 'number' && b.ping >= 0 ? b.ping : 0,
                },
              },
              upsert: true,
            },
          });
        }
      }
      if (ops.length > 0) {
        await col.bulkWrite(ops, { ordered: false }).catch(() => undefined);
      }
    } catch {
      // Non-fatal
    }
  }

  // Ensure archive index & begin background sync every 30s
  const dbsInit = await connectDbs();
  await dbsInit.core
    .collection('status_heartbeats')
    .createIndex({ monitorId: 1, at: -1 })
    .catch(() => undefined);
  await dbsInit.core
    .collection('status_heartbeats')
    .createIndex({ monitorId: 1, time: 1 }, { unique: true })
    .catch(() => undefined);
  void syncUptimeKumaHeartbeats();
  setInterval(() => void syncUptimeKumaHeartbeats(), 30_000).unref();

  app.get<{ Querystring: { range?: string } }>('/public/status', async (request, reply) => {
    const rawRange = (request.query?.range || '1h').toLowerCase();
    const range = Object.prototype.hasOwnProperty.call(RANGE_MS, rawRange) ? rawRange : '1h';
    const cached = statusCacheMap.get(range);
    if (cached && Date.now() < cached.expiresAt) {
      return reply.send(cached.payload);
    }

    try {
      if (!lastKumaMeta) {
        await syncUptimeKumaHeartbeats();
      }
      if (!lastKumaMeta) {
        return reply.status(502).send({
          error: { code: 'status_unavailable', message: 'Status feed unavailable' },
        });
      }

      const { core } = await connectDbs();
      const col = core.collection('status_heartbeats');
      const nowMs = Date.now();
      const windowMs = RANGE_MS[range];
      let startMs: number;
      if (windowMs !== null) {
        startMs = nowMs - windowMs;
      } else {
        const earliest = await col
          .find({}, { projection: { _id: 0, at: 1 } })
          .sort({ at: 1 })
          .limit(1)
          .toArray();
        const eAt = earliest[0]?.at;
        startMs = eAt instanceof Date ? eAt.getTime() : eAt ? new Date(String(eAt)).getTime() : nowMs - 3600_000;
      }
      const since = windowMs !== null ? new Date(startMs) : null;
      const match: Record<string, unknown> = since ? { at: { $gte: since } } : {};

      const MAX_BARS = 48;
      const spanMs = Math.max(1000, nowMs - startMs);
      const bucketMs = spanMs / MAX_BARS;

      const [statsRows, latestRows, bucketRows] = await Promise.all([
        col
          .aggregate([
            { $match: match },
            {
              $group: {
                _id: '$monitorId',
                total: { $sum: 1 },
                upCount: { $sum: { $cond: [{ $eq: ['$status', 1] }, 1, 0] } },
                avgPing: { $avg: '$ping' },
                peakPing: { $max: '$ping' },
              },
            },
          ])
          .toArray(),
        col
          .aggregate([
            { $sort: { at: -1 } },
            {
              $group: {
                _id: '$monitorId',
                status: { $first: '$status' },
                ping: { $first: '$ping' },
                time: { $first: '$time' },
              },
            },
          ])
          .toArray(),
        col
          .aggregate([
            { $match: match },
            {
              $project: {
                monitorId: 1,
                status: 1,
                ping: 1,
                time: 1,
                at: 1,
                bucket: {
                  $min: [
                    MAX_BARS - 1,
                    {
                      $max: [
                        0,
                        {
                          $floor: {
                            $divide: [{ $subtract: [{ $toLong: '$at' }, startMs] }, bucketMs],
                          },
                        },
                      ],
                    },
                  ],
                },
              },
            },
            { $sort: { at: 1 } },
            {
              $group: {
                _id: { monitorId: '$monitorId', bucket: '$bucket' },
                anyDown: { $max: { $cond: [{ $eq: ['$status', 1] }, 0, 1] } },
                avgPing: { $avg: '$ping' },
                time: { $last: '$time' },
              },
            },
            { $sort: { '_id.monitorId': 1, '_id.bucket': 1 } },
          ])
          .toArray(),
      ]);

      const statsMap = new Map<number, { total: number; upCount: number; avgPing: number; peakPing: number }>();
      for (const s of statsRows) {
        statsMap.set(Number(s._id), {
          total: Number(s.total || 0),
          upCount: Number(s.upCount || 0),
          avgPing: Math.round(Number(s.avgPing || 0)),
          peakPing: Math.round(Number(s.peakPing || 0)),
        });
      }

      const latestMap = new Map<number, { status: number; ping: number; time: string }>();
      for (const l of latestRows) {
        latestMap.set(Number(l._id), {
          status: Number(l.status) === 1 ? 1 : 0,
          ping: typeof l.ping === 'number' ? Math.round(l.ping) : 0,
          time: String(l.time || ''),
        });
      }

      const barsMap = new Map<number, Array<{ status: 'up' | 'down'; time: string; ping: number }>>();
      for (const r of bucketRows) {
        const mId = Number(r._id?.monitorId);
        const list = barsMap.get(mId) || [];
        list.push({
          status: r.anyDown ? 'down' : 'up',
          time: String(r.time || ''),
          ping: Math.round(Number(r.avgPing || 0)),
        });
        barsMap.set(mId, list);
      }

      let totalMonitors = 0;
      let upMonitors = 0;
      const allPings: number[] = [];

      const groups = lastKumaMeta.groups.map((g) => {
        const monitors = g.monitors.map((m) => {
          totalMonitors++;
          const st = statsMap.get(m.id);
          const latest = latestMap.get(m.id);
          const status: 'up' | 'down' | 'pending' = !latest
            ? 'pending'
            : latest.status === 1
            ? 'up'
            : 'down';
          if (status === 'up') upMonitors++;

          const currentPing = latest ? latest.ping : 0;
          const avgPing = st ? st.avgPing : currentPing;
          const peakPing = st ? st.peakPing : currentPing;
          if (currentPing > 0) allPings.push(currentPing);

          const uptimePct =
            st && st.total > 0
              ? Number(((st.upCount / st.total) * 100).toFixed(2))
              : 100;

          return {
            id: m.id,
            name: m.name,
            status,
            uptime24h: uptimePct,
            samples: st ? st.total : 0,
            currentPing,
            avgPing,
            peakPing,
            heartbeats: barsMap.get(m.id) || [],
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
        range,
        title: lastKumaMeta.title,
        description: lastKumaMeta.description,
        icon: lastKumaMeta.icon,
        overallStatus,
        overallUptime,
        totalMonitors,
        upMonitors,
        avgLatency,
        updatedAt: new Date().toISOString(),
        groups,
      };

      statusCacheMap.set(range, { expiresAt: Date.now() + 5000, payload });
      return reply.send(payload);
    } catch {
      return reply.status(502).send({
        error: { code: 'status_unavailable', message: 'Could not reach monitoring engine' },
      });
    }
  });

  await connectDbs();

  // Hydrate Redis platform:config on startup
  try {
    const doc = await dbsInit.core.collection('platform_config').findOne({ _id: 'global' as any });
    const cfg = mergeWithDefaults(doc?.values);
    await dbsInit.redis.set(PLATFORM_CONFIG_REDIS_KEY, JSON.stringify(cfg)).catch(() => undefined);
  } catch {
    // Non-fatal
  }

  // Public read-only config subset for web/mobile clients (cached 10s)
  let publicConfigCache: { expiresAt: number; payload: unknown } | null = null;
  app.get('/public/config', async (_request, reply) => {
    if (publicConfigCache && Date.now() < publicConfigCache.expiresAt) {
      return reply.send(publicConfigCache.payload);
    }
    const { core, redis } = await connectDbs();
    let cfg = null;
    try {
      const raw = await redis.get(PLATFORM_CONFIG_REDIS_KEY);
      if (raw) cfg = mergeWithDefaults(JSON.parse(raw));
    } catch {
      // fall back to Mongo
    }
    if (!cfg) {
      const doc = await core.collection('platform_config').findOne({ _id: 'global' as any });
      cfg = mergeWithDefaults(doc?.values);
    }
    publicConfigCache = { expiresAt: Date.now() + 10_000, payload: cfg };
    return reply.send(cfg);
  });

  // Public update check: GET /public/app-update?platform=android|ios|windows|linux|macos&version=1.1.2
  app.get<{ Querystring: { platform?: string; version?: string } }>(
    '/public/app-update',
    async (request, reply) => {
      const rawPlatform = String(request.query?.platform || 'android').trim().toLowerCase();
      const platformMap: Record<string, 'android' | 'ios' | DesktopOs> = {
        android: 'android',
        ios: 'ios',
        windows: 'windows',
        win: 'windows',
        win32: 'windows',
        linux: 'linux',
        macos: 'macos',
        mac: 'macos',
        darwin: 'macos',
        osx: 'macos',
      };
      const platform = platformMap[rawPlatform] || 'android';
      const currentVersion = String(request.query?.version || '0.0.0').trim();
      const { core, redis } = await connectDbs();
      let cfg = null;
      try {
        const raw = await redis.get(PLATFORM_CONFIG_REDIS_KEY);
        if (raw) cfg = mergeWithDefaults(JSON.parse(raw));
      } catch {
        // fallback to mongo
      }
      if (!cfg) {
        const doc = await core.collection('platform_config').findOne({ _id: 'global' as any });
        cfg = mergeWithDefaults(doc?.values);
      }

      if (platform === 'windows' || platform === 'linux' || platform === 'macos') {
        const resolved = resolveDesktopUpdate(cfg, platform);
        let status: 'up_to_date' | 'optional' | 'force' = 'up_to_date';
        if (resolved.enabled) {
          const belowMin = compareSemver(currentVersion, resolved.minSupportedVersion) < 0;
          const belowLatest = compareSemver(currentVersion, resolved.latestVersion) < 0;
          if (belowMin) {
            status = 'force';
          } else if (belowLatest && resolved.mode === 'force') {
            status = 'force';
          } else if (belowLatest && resolved.mode === 'optional') {
            status = 'optional';
          }
        }
        return reply.send({
          platform,
          category: 'desktop',
          source: resolved.source,
          currentVersion,
          status,
          enabled: resolved.enabled,
          mode: resolved.mode,
          latestVersion: resolved.latestVersion,
          minSupportedVersion: resolved.minSupportedVersion,
          downloadUrl: resolved.downloadUrl,
          altDownloadUrl: resolved.altDownloadUrl,
          rpmDownloadUrl: resolved.rpmDownloadUrl,
          releasesUrl: resolved.releasesUrl,
          title: resolved.title,
          message: resolved.message,
          releaseNotes: resolved.releaseNotes,
          forceButtonText: resolved.forceButtonText,
          dismissButtonText: resolved.dismissButtonText,
          allowSkipVersion: resolved.allowSkipVersion,
          checkIntervalMinutes: resolved.checkIntervalMinutes,
        });
      }

      const mu = cfg.mobileUpdate;
      const downloadUrl = platform === 'ios' ? mu.iosDownloadUrl : mu.androidDownloadUrl;
      let status: 'up_to_date' | 'optional' | 'force' = 'up_to_date';

      if (mu.enabled) {
        const belowMin = compareSemver(currentVersion, mu.minSupportedVersion) < 0;
        const belowLatest = compareSemver(currentVersion, mu.latestVersion) < 0;
        if (belowMin) {
          status = 'force';
        } else if (belowLatest && mu.mode === 'force') {
          status = 'force';
        } else if (belowLatest && mu.mode === 'optional') {
          status = 'optional';
        }
      }

      return reply.send({
        platform,
        category: 'mobile',
        currentVersion,
        status,
        enabled: mu.enabled,
        mode: mu.mode,
        latestVersion: mu.latestVersion,
        minSupportedVersion: mu.minSupportedVersion,
        downloadUrl,
        title: mu.title,
        message: mu.message,
        releaseNotes: mu.releaseNotes
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean),
        forceButtonText: mu.forceButtonText,
        dismissButtonText: mu.dismissButtonText,
        allowSkipVersion: mu.allowSkipVersion,
      });
    }
  );

  // Public downloads manifest for nebron.live/downloads & Zenuxs Hub (cached 15s)
  let publicDownloadsCache: { expiresAt: number; payload: unknown } | null = null;
  app.get('/public/downloads', async (_request, reply) => {
    if (publicDownloadsCache && Date.now() < publicDownloadsCache.expiresAt) {
      return reply.send(publicDownloadsCache.payload);
    }
    const { core, redis } = await connectDbs();
    let cfg = null;
    try {
      const raw = await redis.get(PLATFORM_CONFIG_REDIS_KEY);
      if (raw) cfg = mergeWithDefaults(JSON.parse(raw));
    } catch {
      // fallback to mongo
    }
    if (!cfg) {
      const doc = await core.collection('platform_config').findOne({ _id: 'global' as any });
      cfg = mergeWithDefaults(doc?.values);
    }

    const win = resolveDesktopUpdate(cfg, 'windows');
    const lin = resolveDesktopUpdate(cfg, 'linux');
    const mac = resolveDesktopUpdate(cfg, 'macos');
    const mu = cfg.mobileUpdate;

    const payload = {
      updatedAt: new Date().toISOString(),
      releasesUrl: cfg.desktopUpdate.releasesUrl,
      globalDesktopMode: cfg.desktopUpdate.mode,
      globalDesktopVersion: cfg.desktopUpdate.latestVersion,
      releaseNotes: cfg.desktopUpdate.releaseNotes
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
      platforms: {
        web: {
          version: 'Always Latest',
          mode: 'auto',
          url: 'https://app.nebron.live',
        },
        android: {
          version: mu.latestVersion,
          minSupportedVersion: mu.minSupportedVersion,
          mode: mu.enabled ? mu.mode : 'none',
          downloadUrl: mu.androidDownloadUrl,
          releaseNotes: mu.releaseNotes
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean),
        },
        ios: {
          version: mu.latestVersion,
          minSupportedVersion: mu.minSupportedVersion,
          mode: mu.enabled ? mu.mode : 'none',
          downloadUrl: mu.iosDownloadUrl,
        },
        windows: {
          version: win.latestVersion,
          minSupportedVersion: win.minSupportedVersion,
          mode: win.enabled ? win.mode : 'none',
          source: win.source,
          downloadUrl: win.downloadUrl,
          altDownloadUrl: win.altDownloadUrl,
          releaseNotes: win.releaseNotes,
        },
        linux: {
          version: lin.latestVersion,
          minSupportedVersion: lin.minSupportedVersion,
          mode: lin.enabled ? lin.mode : 'none',
          source: lin.source,
          downloadUrl: lin.downloadUrl,
          altDownloadUrl: lin.altDownloadUrl,
          rpmDownloadUrl: lin.rpmDownloadUrl,
          releaseNotes: lin.releaseNotes,
        },
        macos: {
          version: mac.latestVersion,
          minSupportedVersion: mac.minSupportedVersion,
          mode: mac.enabled ? mac.mode : 'none',
          source: mac.source,
          downloadUrl: mac.downloadUrl,
          releaseNotes: mac.releaseNotes,
        },
      },
    };
    publicDownloadsCache = { expiresAt: Date.now() + 15_000, payload };
    return reply.send(payload);
  });

  // Hydrate Redis platform:plans on startup
  try {
    const planDocs = await dbsInit.core.collection('premium_plans').find({}).toArray();
    const byId = new Map<string, any>(planDocs.map((d) => [String(d._id), d]));
    const hydratedPlans = PLAN_IDS.map((id) => mergePlanWithDefault(id, byId.get(id)?.data));
    await dbsInit.redis.set(PREMIUM_PLANS_REDIS_KEY, JSON.stringify(hydratedPlans)).catch(() => undefined);
  } catch {
    // Non-fatal
  }

  // Public pricing & perks catalog: GET /public/plans
  let publicPlansCache: { expiresAt: number; payload: unknown } | null = null;
  app.get('/public/plans', async (_request, reply) => {
    if (publicPlansCache && Date.now() < publicPlansCache.expiresAt) {
      return reply.send(publicPlansCache.payload);
    }
    const { core, redis } = await connectDbs();
    let plans = null;
    try {
      const raw = await redis.get(PREMIUM_PLANS_REDIS_KEY);
      if (raw) {
        const arr = JSON.parse(raw) as any[];
        if (Array.isArray(arr) && arr.length > 0) {
          const map = new Map(arr.map((p) => [p.id, p]));
          plans = PLAN_IDS.map((id) => mergePlanWithDefault(id, map.get(id)));
        }
      }
    } catch {
      // fall back to Mongo
    }
    if (!plans) {
      const docs = await core.collection('premium_plans').find({}).toArray();
      const byId = new Map<string, any>(docs.map((d) => [String(d._id), d]));
      plans = PLAN_IDS.map((id) => mergePlanWithDefault(id, byId.get(id)?.data));
    }
    const payload = {
      plans: plans.filter((p) => p.enabled).sort((a, b) => a.sortOrder - b.sortOrder),
    };
    publicPlansCache = { expiresAt: Date.now() + 10_000, payload };
    return reply.send(payload);
  });

  await app.register(authRoutes);
  await app.register(adminRoutes);
  await app.register(publicAnnouncementsRoutes);
  await app.register(adminAdvancedRoutes);

  await app.listen({ port: config.port, host: '0.0.0.0' });
  app.log.info(`nebron-admin-api listening on :${config.port}`);
}

main().catch((err) => {
  console.error('Failed to start admin-api:', err);
  process.exit(1);
});
