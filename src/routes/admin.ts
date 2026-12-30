import type { FastifyPluginAsync } from 'fastify';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { config } from '../config.js';
import { getDbs } from '../db.js';
import { recordAuditLog, requireAdmin } from '../auth.js';
import { buildDateBuckets, escapeRegex, resolveMediaUrl, toCsv, toIso } from '../utils.js';
import {
  DEFAULT_PLATFORM_CONFIG,
  PLATFORM_CONFIG_CHANNEL,
  PLATFORM_CONFIG_REDIS_KEY,
  computeConfigDiff,
  mergeWithDefaults,
  partialPlatformConfigSchema,
  platformConfigSchema,
  type PlatformConfigSection,
} from '../platform-config.js';
import {
  DEFAULT_PREMIUM_PLANS,
  PLAN_IDS,
  PREMIUM_PLANS_REDIS_KEY,
  grantSubscriptionSchema,
  mergePlanWithDefault,
  updatePremiumPlanSchema,
  type PlanId,
  type PremiumPlan,
} from '../premium-plans.js';

const visibilitySchema = z.object({
  visibility: z.enum(['open', 'public', 'unlisted', 'private']),
});

const toggleSchema = z.object({
  value: z.boolean(),
  reason: z.string().max(400).optional(),
});

async function fetchLiveVoiceUsers(): Promise<
  Array<{
    userId: string;
    spaceId: string;
    channelId: string;
    muted?: boolean;
    deafened?: boolean;
    joinedAt?: string;
  }>
> {
  try {
    const res = await fetch(`${config.voiceUrl}/internal/spaces/active-voice-users`, {
      headers: { 'x-internal-token': config.internalToken },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { participants?: any[] };
    return Array.isArray(data.participants) ? data.participants : [];
  } catch {
    return [];
  }
}

async function aggregateCountsByFormat(
  collection: any,
  dateField: string,
  since: Date | null,
  format: string,
  extraMatch: Record<string, unknown> = {}
): Promise<Map<string, number>> {
  const match: Record<string, unknown> = since
    ? { ...extraMatch, [dateField]: { $gte: since } }
    : { ...extraMatch };
  const rows = await collection
    .aggregate([
      { $match: match },
      {
        $group: {
          _id: { $dateToString: { format, date: `$${dateField}` } },
          count: { $sum: 1 },
        },
      },
    ])
    .toArray()
    .catch(() => []);
  const map = new Map<string, number>();
  for (const r of rows) {
    if (r?._id) map.set(String(r._id), Number(r.count || 0));
  }
  return map;
}

function buildRangeSpec(range: string): {
  since: Date | null;
  format: string;
  buckets: Array<{ key: string; label: string }>;
  granularity: string;
} {
  const now = new Date();
  if (range === '1h' || range === '6h' || range === '24h') {
    const windowMs = range === '1h' ? 3600_000 : range === '6h' ? 6 * 3600_000 : 24 * 3600_000;
    const since = new Date(now.getTime() - windowMs);
    const stepMs = range === '1h' ? 5 * 60_000 : range === '6h' ? 30 * 60_000 : 60 * 60_000;
    const count = Math.round(windowMs / stepMs);
    const buckets: Array<{ key: string; label: string }> = [];
    for (let i = count - 1; i >= 0; i--) {
      const d = new Date(Math.floor((now.getTime() - i * stepMs) / stepMs) * stepMs);
      const hh = String(d.getUTCHours()).padStart(2, '0');
      const mm = String(d.getUTCMinutes()).padStart(2, '0');
      const key =
        range === '24h'
          ? `${d.toISOString().slice(0, 10)} ${hh}:00`
          : `${d.toISOString().slice(0, 10)} ${hh}:${mm}`;
      buckets.push({ key, label: `${hh}:${mm}` });
    }
    return {
      since,
      format: range === '24h' ? '%Y-%m-%d %H:00' : '%Y-%m-%d %H:%M',
      buckets,
      granularity: range === '24h' ? 'hourly' : 'sub-hourly',
    };
  }
  if (range === '365d' || range === 'all') {
    const months = range === '365d' ? 12 : 24;
    const buckets: Array<{ key: string; label: string }> = [];
    for (let i = months - 1; i >= 0; i--) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
      const key = d.toISOString().slice(0, 7);
      buckets.push({ key, label: key });
    }
    const since =
      range === '365d'
        ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1))
        : null;
    return { since, format: '%Y-%m', buckets, granularity: 'monthly' };
  }
  const days = range === '7d' ? 7 : range === '90d' ? 90 : 30;
  const dateBuckets = buildDateBuckets(days);
  return {
    since: new Date(Date.now() - days * 86_400_000),
    format: '%Y-%m-%d',
    buckets: dateBuckets.map((d) => ({ key: d, label: d.slice(5) })),
    granularity: 'daily',
  };
}

async function aggregateDailyCounts(
  collection: any,
  dateField: string,
  days: number,
  extraMatch: Record<string, unknown> = {}
): Promise<Map<string, number>> {
  const since = new Date(Date.now() - days * 86_400_000);
  const rows = await collection
    .aggregate([
      { $match: { ...extraMatch, [dateField]: { $gte: since } } },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: `$${dateField}` } },
          count: { $sum: 1 },
        },
      },
    ])
    .toArray()
    .catch(() => []);
  const map = new Map<string, number>();
  for (const r of rows) {
    if (r?._id) map.set(String(r._id), Number(r.count || 0));
  }
  return map;
}

export const adminRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', requireAdmin);

  // GET /admin/overview — Executive KPIs + 30-day growth series + visibility split
  app.get('/admin/overview', async (_request, reply) => {
    const { core, spaces, bots, redis } = getDbs();
    const todayKey = `stats:messages:${new Date().toISOString().slice(0, 10)}`;

    const [
      totalUsers,
      verifiedUsers,
      bannedUsers,
      privateUsers,
      adminUsers,
      totalSpaces,
      verifiedSpaces,
      openSpaces,
      publicSpaces,
      unlistedSpaces,
      privateSpaces,
      totalChannels,
      totalPosts,
      totalReels,
      totalStories,
      totalBots,
      messagesTodayRaw,
      voiceParticipants,
      userGrowth,
      spaceGrowth,
      postGrowth,
      reelGrowth,
      topSpacesDocs,
    ] = await Promise.all([
      core.collection('profiles').countDocuments({}),
      core.collection('profiles').countDocuments({ verified: true }),
      core.collection('profiles').countDocuments({ isBanned: true }),
      core.collection('profiles').countDocuments({ isPrivate: true }),
      core.collection('profiles').countDocuments({ isAdmin: true }),
      spaces.collection('spaces').countDocuments({}),
      spaces.collection('spaces').countDocuments({ verified: true }),
      spaces.collection('spaces').countDocuments({ visibility: 'open' }),
      spaces.collection('spaces').countDocuments({ visibility: 'public' }),
      spaces.collection('spaces').countDocuments({
        $or: [{ visibility: 'unlisted' }, { visibility: { $exists: false } }],
      }),
      spaces.collection('spaces').countDocuments({ visibility: 'private' }),
      spaces.collection('channels').countDocuments({}),
      core.collection('posts').countDocuments({ deleted: false }),
      core.collection('reels').countDocuments({ deleted: false }),
      core.collection('stories').countDocuments({}),
      bots.collection('bots').countDocuments({}).catch(() => 0),
      redis.get(todayKey).catch(() => '0'),
      fetchLiveVoiceUsers(),
      aggregateDailyCounts(core.collection('profiles'), 'createdAt', 30),
      aggregateDailyCounts(spaces.collection('spaces'), 'createdAt', 30),
      aggregateDailyCounts(core.collection('posts'), 'createdAt', 30, { deleted: false }),
      aggregateDailyCounts(core.collection('reels'), 'createdAt', 30, { deleted: false }),
      spaces.collection('spaces')
        .find({})
        .sort({ memberCount: -1 })
        .limit(6)
        .project({ name: 1, iconKey: 1, memberCount: 1, visibility: 1, verified: 1, category: 1 })
        .toArray(),
    ]);

    const activeRoomSet = new Set(voiceParticipants.map((p) => `${p.spaceId}:${p.channelId}`));
    const buckets = buildDateBuckets(30);
    const growthSeries = buckets.map((date) => ({
      date,
      label: date.slice(5),
      users: userGrowth.get(date) || 0,
      spaces: spaceGrowth.get(date) || 0,
      posts: postGrowth.get(date) || 0,
      reels: reelGrowth.get(date) || 0,
    }));

    return reply.send({
      kpis: {
        totalUsers,
        verifiedUsers,
        bannedUsers,
        privateUsers,
        adminUsers,
        totalSpaces,
        verifiedSpaces,
        openSpaces,
        totalChannels,
        totalPosts,
        totalReels,
        totalStories,
        totalBots,
        messagesToday: Number(messagesTodayRaw || 0),
        activeVoiceUsers: voiceParticipants.length,
        activeVoiceRooms: activeRoomSet.size,
      },
      visibilityDistribution: [
        { name: 'Open', value: openSpaces, color: '#10b981' },
        { name: 'Public', value: publicSpaces, color: '#6366f1' },
        { name: 'Unlisted', value: unlistedSpaces, color: '#f59e0b' },
        { name: 'Private', value: privateSpaces, color: '#ef4444' },
      ],
      growthSeries,
      topSpaces: topSpacesDocs.map((s) => ({
        id: s._id.toString(),
        name: s.name,
        iconUrl: resolveMediaUrl(s.iconKey),
        memberCount: s.memberCount ?? 0,
        visibility: s.visibility ?? 'unlisted',
        verified: Boolean(s.verified),
        category: s.category ?? null,
      })),
    });
  });

  // GET /admin/analytics?range=1h|6h|24h|7d|30d|90d|365d|all
  app.get<{ Querystring: { range?: string } }>('/admin/analytics', async (request, reply) => {
    const allowedRanges = new Set(['1h', '6h', '24h', '7d', '30d', '90d', '365d', 'all']);
    const rawRange = (request.query?.range || '30d').toLowerCase();
    const range = allowedRanges.has(rawRange) ? rawRange : '30d';
    const spec = buildRangeSpec(range);
    const { core, spaces } = getDbs();

    const [
      userGrowth,
      spaceGrowth,
      postGrowth,
      reelGrowth,
      postEngagementAgg,
      reelEngagementAgg,
      channelKindAgg,
      topCreatorsDocs,
      topSpacesDocs,
      totalUsers,
      verifiedUsers,
      privateUsers,
      bannedUsers,
      totalSpaces,
      openSpaces,
    ] = await Promise.all([
      aggregateCountsByFormat(core.collection('profiles'), 'createdAt', spec.since, spec.format),
      aggregateCountsByFormat(spaces.collection('spaces'), 'createdAt', spec.since, spec.format),
      aggregateCountsByFormat(core.collection('posts'), 'createdAt', spec.since, spec.format, { deleted: false }),
      aggregateCountsByFormat(core.collection('reels'), 'createdAt', spec.since, spec.format, { deleted: false }),
      core
        .collection('posts')
        .aggregate([
          { $match: { deleted: false } },
          {
            $group: {
              _id: null,
              likes: { $sum: { $ifNull: ['$likeCount', 0] } },
              comments: { $sum: { $ifNull: ['$commentCount', 0] } },
              shares: { $sum: { $ifNull: ['$shareCount', 0] } },
              saves: { $sum: { $ifNull: ['$saveCount', 0] } },
            },
          },
        ])
        .toArray(),
      core
        .collection('reels')
        .aggregate([
          { $match: { deleted: false } },
          {
            $group: {
              _id: null,
              views: { $sum: { $ifNull: ['$viewCount', 0] } },
              likes: { $sum: { $ifNull: ['$likeCount', 0] } },
              comments: { $sum: { $ifNull: ['$commentCount', 0] } },
              shares: { $sum: { $ifNull: ['$shareCount', 0] } },
              saves: { $sum: { $ifNull: ['$saveCount', 0] } },
            },
          },
        ])
        .toArray(),
      spaces
        .collection('channels')
        .aggregate([{ $group: { _id: { $ifNull: ['$kind', 'text'] }, count: { $sum: 1 } } }])
        .toArray(),
      core
        .collection('profiles')
        .find({ isBanned: { $ne: true } })
        .sort({ followerCount: -1 })
        .limit(10)
        .project({ userId: 1, username: 1, name: 1, avatarKey: 1, verified: 1, followerCount: 1, followingCount: 1 })
        .toArray(),
      spaces
        .collection('spaces')
        .find({})
        .sort({ memberCount: -1 })
        .limit(10)
        .project({ name: 1, iconKey: 1, memberCount: 1, visibility: 1, verified: 1, category: 1 })
        .toArray(),
      core.collection('profiles').countDocuments({}),
      core.collection('profiles').countDocuments({ verified: true }),
      core.collection('profiles').countDocuments({ isPrivate: true }),
      core.collection('profiles').countDocuments({ isBanned: true }),
      spaces.collection('spaces').countDocuments({}),
      spaces.collection('spaces').countDocuments({ visibility: 'open' }),
    ]);

    const series =
      range === '1h' || range === '6h'
        ? await (async () => {
            const windowMs = range === '1h' ? 3600_000 : 6 * 3600_000;
            const stepMs = range === '1h' ? 5 * 60_000 : 30 * 60_000;
            const nowMs = Date.now();
            const startMs = nowMs - windowMs;
            const countBucket = async (col: any, extra: Record<string, unknown> = {}) => {
              const rows = await col
                .aggregate([
                  { $match: { ...extra, createdAt: { $gte: new Date(startMs) } } },
                  {
                    $group: {
                      _id: {
                        $floor: {
                          $divide: [{ $subtract: [{ $toLong: '$createdAt' }, startMs] }, stepMs],
                        },
                      },
                      count: { $sum: 1 },
                    },
                  },
                ])
                .toArray()
                .catch(() => []);
              const m = new Map<number, number>();
              for (const r of rows) m.set(Number(r._id), Number(r.count || 0));
              return m;
            };
            const [uM, sM, pM, rM] = await Promise.all([
              countBucket(core.collection('profiles')),
              countBucket(spaces.collection('spaces')),
              countBucket(core.collection('posts'), { deleted: false }),
              countBucket(core.collection('reels'), { deleted: false }),
            ]);
            return spec.buckets.map((b, idx) => ({
              date: b.key,
              label: b.label,
              users: uM.get(idx) || 0,
              spaces: sM.get(idx) || 0,
              posts: pM.get(idx) || 0,
              reels: rM.get(idx) || 0,
            }));
          })()
        : spec.buckets.map((b) => ({
            date: b.key,
            label: b.label,
            users: userGrowth.get(b.key) || 0,
            spaces: spaceGrowth.get(b.key) || 0,
            posts: postGrowth.get(b.key) || 0,
            reels: reelGrowth.get(b.key) || 0,
          }));

    const pe = postEngagementAgg[0] || {};
    const re = reelEngagementAgg[0] || {};

    return reply.send({
      range,
      granularity: spec.granularity,
      series,
      engagement: {
        reelViews: Number(re.views || 0),
        totalLikes: Number(pe.likes || 0) + Number(re.likes || 0),
        totalComments: Number(pe.comments || 0) + Number(re.comments || 0),
        totalShares: Number(pe.shares || 0) + Number(re.shares || 0),
        totalSaves: Number(pe.saves || 0) + Number(re.saves || 0),
        postLikes: Number(pe.likes || 0),
        reelLikes: Number(re.likes || 0),
      },
      channelTypes: channelKindAgg
        .map((c) => ({ kind: String(c._id), count: Number(c.count || 0) }))
        .sort((a, b) => b.count - a.count),
      topCreators: topCreatorsDocs.map((u) => ({
        userId: u.userId,
        username: u.username,
        name: u.name ?? null,
        avatarUrl: resolveMediaUrl(u.avatarKey),
        verified: Boolean(u.verified),
        followerCount: u.followerCount ?? 0,
        followingCount: u.followingCount ?? 0,
      })),
      topSpaces: topSpacesDocs.map((s) => ({
        id: s._id.toString(),
        name: s.name,
        iconUrl: resolveMediaUrl(s.iconKey),
        memberCount: s.memberCount ?? 0,
        visibility: s.visibility ?? 'unlisted',
        verified: Boolean(s.verified),
        category: s.category ?? null,
      })),
      funnel: {
        verifiedRate: totalUsers > 0 ? Number(((verifiedUsers / totalUsers) * 100).toFixed(1)) : 0,
        privateRate: totalUsers > 0 ? Number(((privateUsers / totalUsers) * 100).toFixed(1)) : 0,
        bannedRate: totalUsers > 0 ? Number(((bannedUsers / totalUsers) * 100).toFixed(1)) : 0,
        openSpaceRate: totalSpaces > 0 ? Number(((openSpaces / totalSpaces) * 100).toFixed(1)) : 0,
      },
    });
  });

  // GET /admin/users
  app.get<{ Querystring: { q?: string; filter?: string; page?: string; limit?: string } }>(
    '/admin/users',
    async (request, reply) => {
      const { core, spaces } = getDbs();
      const q = (request.query?.q || '').trim();
      const filter = request.query?.filter || 'all';
      const page = Math.max(1, Number(request.query?.page || 1));
      const limit = Math.min(100, Math.max(1, Number(request.query?.limit || 25)));

      const mongoFilter: Record<string, unknown> = {};
      if (q) {
        const re = new RegExp(escapeRegex(q), 'i');
        mongoFilter.$or = [{ username: re }, { name: re }, { userId: re }, { signupPlatform: re }, { signupSpaceName: re }, { signupInviteCode: re }];
      }
      if (filter === 'verified') mongoFilter.verified = true;
      else if (filter === 'banned') mongoFilter.isBanned = true;
      else if (filter === 'private') mongoFilter.isPrivate = true;
      else if (filter === 'admin') mongoFilter.isAdmin = true;

      const [docs, total, byPlatformAgg, bySpaceAgg] = await Promise.all([
        core
          .collection('profiles')
          .find(mongoFilter)
          .sort({ createdAt: -1, _id: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .toArray(),
        core.collection('profiles').countDocuments(mongoFilter),
        core
          .collection('profiles')
          .aggregate([
            {
              $group: {
                _id: { $ifNull: ['$signupPlatform', 'unknown'] },
                count: { $sum: 1 },
              },
            },
            { $sort: { count: -1 } },
            { $limit: 12 },
          ])
          .toArray()
          .catch(() => []),
        core
          .collection('profiles')
          .aggregate([
            { $match: { signupSpaceId: { $type: 'string', $ne: '' } } },
            {
              $group: {
                _id: '$signupSpaceId',
                spaceName: { $first: '$signupSpaceName' },
                count: { $sum: 1 },
              },
            },
            { $sort: { count: -1 } },
            { $limit: 12 },
          ])
          .toArray()
          .catch(() => []),
      ]);

      // Resolve any missing space names from spaces collection
      const missingSpaceIds = new Set<string>();
      for (const u of docs) {
        if (u.signupSpaceId && !u.signupSpaceName && ObjectId.isValid(String(u.signupSpaceId))) {
          missingSpaceIds.add(String(u.signupSpaceId));
        }
      }
      for (const s of bySpaceAgg) {
        if (s._id && !s.spaceName && ObjectId.isValid(String(s._id))) {
          missingSpaceIds.add(String(s._id));
        }
      }
      const spaceNameById = new Map<string, string>();
      if (missingSpaceIds.size > 0) {
        const sDocs = await spaces
          .collection('spaces')
          .find(
            { _id: { $in: Array.from(missingSpaceIds).map((id) => new ObjectId(id)) } },
            { projection: { name: 1 } }
          )
          .toArray()
          .catch(() => []);
        for (const sd of sDocs) {
          if (sd._id && sd.name) spaceNameById.set(sd._id.toString(), String(sd.name));
        }
      }

      return reply.send({
        users: docs.map((u) => ({
          userId: u.userId,
          username: u.username,
          name: u.name ?? null,
          bio: u.bio ?? null,
          avatarUrl: resolveMediaUrl(u.avatarKey),
          verified: Boolean(u.verified),
          isBanned: Boolean(u.isBanned),
          banReason: u.banReason ?? null,
          isPrivate: Boolean(u.isPrivate),
          isAdmin: Boolean(u.isAdmin),
          followerCount: u.followerCount ?? 0,
          followingCount: u.followingCount ?? 0,
          signupPlatform: u.signupPlatform ?? null,
          signupReferrer: u.signupReferrer ?? null,
          signupInviteCode: u.signupInviteCode ?? null,
          signupSpaceId: u.signupSpaceId ?? null,
          signupSpaceName:
            u.signupSpaceName ?? (u.signupSpaceId ? spaceNameById.get(String(u.signupSpaceId)) ?? null : null),
          createdAt: toIso(u.createdAt),
        })),
        total,
        page,
        limit,
        acquisitionSummary: {
          byPlatform: byPlatformAgg.map((p) => ({
            platform: String(p._id || 'unknown'),
            count: Number(p.count || 0),
          })),
          bySpace: bySpaceAgg.map((s) => ({
            spaceId: String(s._id),
            spaceName: s.spaceName || spaceNameById.get(String(s._id)) || String(s._id),
            count: Number(s.count || 0),
          })),
        },
      });
    }
  );

  // PATCH /admin/users/:userId/verify
  app.patch<{ Params: { userId: string } }>('/admin/users/:userId/verify', async (request, reply) => {
    const body = toggleSchema.parse(request.body);
    const { core } = getDbs();
    const res = await core.collection('profiles').updateOne(
      { userId: request.params.userId },
      {
        $set: {
          verified: body.value,
          verifiedAt: body.value ? new Date() : null,
          verifiedBy: body.value ? request.admin!.userId : null,
        },
      }
    );
    if (res.matchedCount === 0) {
      return reply.status(404).send({ error: { code: 'not_found', message: 'User not found' } });
    }
    await recordAuditLog({
      actor: request.admin!,
      action: body.value ? 'user.verify' : 'user.unverify',
      targetType: 'user',
      targetId: request.params.userId,
      ip: request.ip,
    });
    return reply.send({ ok: true, verified: body.value });
  });

  // PATCH /admin/users/:userId/ban
  app.patch<{ Params: { userId: string } }>('/admin/users/:userId/ban', async (request, reply) => {
    const body = toggleSchema.parse(request.body);
    const { core } = getDbs();
    const res = await core.collection('profiles').updateOne(
      { userId: request.params.userId },
      {
        $set: {
          isBanned: body.value,
          banReason: body.value ? body.reason || 'Policy violation' : null,
          bannedAt: body.value ? new Date() : null,
        },
      }
    );
    if (res.matchedCount === 0) {
      return reply.status(404).send({ error: { code: 'not_found', message: 'User not found' } });
    }
    await recordAuditLog({
      actor: request.admin!,
      action: body.value ? 'user.ban' : 'user.unban',
      targetType: 'user',
      targetId: request.params.userId,
      details: body.reason ? { reason: body.reason } : {},
      ip: request.ip,
    });
    return reply.send({ ok: true, isBanned: body.value });
  });

  // PATCH /admin/users/:userId/admin
  app.patch<{ Params: { userId: string } }>('/admin/users/:userId/admin', async (request, reply) => {
    const body = toggleSchema.parse(request.body);
    const { core } = getDbs();
    const res = await core.collection('profiles').updateOne(
      { userId: request.params.userId },
      { $set: { isAdmin: body.value } }
    );
    if (res.matchedCount === 0) {
      return reply.status(404).send({ error: { code: 'not_found', message: 'User not found' } });
    }
    await recordAuditLog({
      actor: request.admin!,
      action: body.value ? 'user.grant_admin' : 'user.revoke_admin',
      targetType: 'user',
      targetId: request.params.userId,
      ip: request.ip,
    });
    return reply.send({ ok: true, isAdmin: body.value });
  });

  // GET /admin/spaces
  app.get<{ Querystring: { q?: string; visibility?: string; verified?: string; page?: string; limit?: string } }>(
    '/admin/spaces',
    async (request, reply) => {
      const { spaces } = getDbs();
      const q = (request.query?.q || '').trim();
      const visibility = request.query?.visibility || 'all';
      const verified = request.query?.verified;
      const page = Math.max(1, Number(request.query?.page || 1));
      const limit = Math.min(100, Math.max(1, Number(request.query?.limit || 25)));

      const filter: Record<string, unknown> = {};
      if (q) {
        const re = new RegExp(escapeRegex(q), 'i');
        filter.$or = [{ name: re }, { description: re }];
      }
      if (visibility !== 'all') {
        if (visibility === 'unlisted') {
          filter.$or = [{ visibility: 'unlisted' }, { visibility: { $exists: false } }];
        } else {
          filter.visibility = visibility;
        }
      }
      if (verified === 'true') filter.verified = true;

      const [docs, total] = await Promise.all([
        spaces
          .collection('spaces')
          .find(filter)
          .sort({ memberCount: -1, _id: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .toArray(),
        spaces.collection('spaces').countDocuments(filter),
      ]);

      return reply.send({
        spaces: docs.map((s) => ({
          id: s._id.toString(),
          name: s.name,
          description: s.description ?? null,
          iconUrl: resolveMediaUrl(s.iconKey),
          bannerUrl: resolveMediaUrl(s.bannerKey),
          ownerId: s.ownerId,
          memberCount: s.memberCount ?? 0,
          visibility: s.visibility ?? 'unlisted',
          category: s.category ?? null,
          verified: Boolean(s.verified),
          createdAt: toIso(s.createdAt),
        })),
        total,
        page,
        limit,
      });
    }
  );

  // PATCH /admin/spaces/:spaceId/verify
  app.patch<{ Params: { spaceId: string } }>('/admin/spaces/:spaceId/verify', async (request, reply) => {
    if (!ObjectId.isValid(request.params.spaceId)) {
      return reply.status(400).send({ error: { code: 'invalid_id', message: 'Invalid space ID' } });
    }
    const body = toggleSchema.parse(request.body);
    const { spaces } = getDbs();
    const res = await spaces
      .collection('spaces')
      .updateOne({ _id: new ObjectId(request.params.spaceId) }, { $set: { verified: body.value } });
    if (res.matchedCount === 0) {
      return reply.status(404).send({ error: { code: 'not_found', message: 'Space not found' } });
    }
    await recordAuditLog({
      actor: request.admin!,
      action: body.value ? 'space.verify' : 'space.unverify',
      targetType: 'space',
      targetId: request.params.spaceId,
      ip: request.ip,
    });
    return reply.send({ ok: true, verified: body.value });
  });

  // PATCH /admin/spaces/:spaceId/visibility
  app.patch<{ Params: { spaceId: string } }>(
    '/admin/spaces/:spaceId/visibility',
    async (request, reply) => {
      if (!ObjectId.isValid(request.params.spaceId)) {
        return reply.status(400).send({ error: { code: 'invalid_id', message: 'Invalid space ID' } });
      }
      const body = visibilitySchema.parse(request.body);
      const { spaces } = getDbs();
      const res = await spaces
        .collection('spaces')
        .updateOne(
          { _id: new ObjectId(request.params.spaceId) },
          { $set: { visibility: body.visibility } }
        );
      if (res.matchedCount === 0) {
        return reply.status(404).send({ error: { code: 'not_found', message: 'Space not found' } });
      }
      await recordAuditLog({
        actor: request.admin!,
        action: 'space.visibility_change',
        targetType: 'space',
        targetId: request.params.spaceId,
        details: { visibility: body.visibility },
        ip: request.ip,
      });
      return reply.send({ ok: true, visibility: body.visibility });
    }
  );

  // DELETE /admin/spaces/:spaceId
  app.delete<{ Params: { spaceId: string } }>('/admin/spaces/:spaceId', async (request, reply) => {
    if (!ObjectId.isValid(request.params.spaceId)) {
      return reply.status(400).send({ error: { code: 'invalid_id', message: 'Invalid space ID' } });
    }
    const { spaces } = getDbs();
    const oid = new ObjectId(request.params.spaceId);
    const existing = await spaces.collection('spaces').findOne({ _id: oid });
    if (!existing) {
      return reply.status(404).send({ error: { code: 'not_found', message: 'Space not found' } });
    }
    await Promise.all([
      spaces.collection('spaces').deleteOne({ _id: oid }),
      spaces.collection('channels').deleteMany({ spaceId: request.params.spaceId }),
      spaces.collection('members').deleteMany({ spaceId: request.params.spaceId }),
      spaces.collection('categories').deleteMany({ spaceId: request.params.spaceId }),
    ]);
    await recordAuditLog({
      actor: request.admin!,
      action: 'space.delete',
      targetType: 'space',
      targetId: request.params.spaceId,
      details: { name: existing.name },
      ip: request.ip,
    });
    return reply.send({ ok: true });
  });

  // GET /admin/content?type=posts|reels&q=&showDeleted=true
  app.get<{ Querystring: { type?: string; q?: string; showDeleted?: string; limit?: string } }>(
    '/admin/content',
    async (request, reply) => {
      const { core } = getDbs();
      const type = request.query?.type === 'reels' ? 'reels' : 'posts';
      const q = (request.query?.q || '').trim();
      const showDeleted = request.query?.showDeleted === 'true';
      const limit = Math.min(80, Math.max(1, Number(request.query?.limit || 30)));

      const filter: Record<string, unknown> = showDeleted ? {} : { deleted: { $ne: true } };
      if (q) {
        const re = new RegExp(escapeRegex(q), 'i');
        filter[type === 'reels' ? 'caption' : 'body'] = re;
      }

      const docs = await core
        .collection(type)
        .find(filter)
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray();

      const authorIds = Array.from(new Set(docs.map((d) => String(d.authorId || '')).filter(Boolean)));
      const authors = authorIds.length
        ? await core
            .collection('profiles')
            .find({ userId: { $in: authorIds } }, { projection: { userId: 1, username: 1, name: 1, avatarKey: 1, verified: 1 } })
            .toArray()
        : [];
      const authorMap = new Map(authors.map((a) => [a.userId, a]));

      return reply.send({
        type,
        items: docs.map((d) => {
          const a = authorMap.get(String(d.authorId || ''));
          return {
            id: d._id.toString(),
            type,
            text: type === 'reels' ? d.caption ?? '' : d.body ?? '',
            mediaUrl:
              type === 'reels'
                ? resolveMediaUrl(d.thumbnailKey, d.thumbnailUrl)
                : resolveMediaUrl(d.imageKey, d.imageUrl),
            videoUrl: type === 'reels' ? resolveMediaUrl(d.videoKey, d.videoUrl) : null,
            likeCount: d.likeCount ?? 0,
            commentCount: d.commentCount ?? 0,
            viewCount: d.viewCount ?? 0,
            deleted: Boolean(d.deleted),
            createdAt: toIso(d.createdAt),
            author: {
              userId: String(d.authorId || ''),
              username: a?.username || 'user',
              name: a?.name ?? null,
              avatarUrl: resolveMediaUrl(a?.avatarKey),
              verified: Boolean(a?.verified),
            },
          };
        }),
      });
    }
  );

  // DELETE /admin/content/:type/:id
  app.delete<{ Params: { type: string; id: string } }>(
    '/admin/content/:type/:id',
    async (request, reply) => {
      const col = request.params.type === 'reels' ? 'reels' : 'posts';
      if (!ObjectId.isValid(request.params.id)) {
        return reply.status(400).send({ error: { code: 'invalid_id', message: 'Invalid ID' } });
      }
      const { core } = getDbs();
      await core.collection(col).updateOne(
        { _id: new ObjectId(request.params.id) },
        { $set: { deleted: true, deletedAt: new Date() } }
      );
      await recordAuditLog({
        actor: request.admin!,
        action: `${col.slice(0, -1)}.delete`,
        targetType: col.slice(0, -1),
        targetId: request.params.id,
        ip: request.ip,
      });
      return reply.send({ ok: true });
    }
  );

  // POST /admin/content/:type/:id/restore
  app.post<{ Params: { type: string; id: string } }>(
    '/admin/content/:type/:id/restore',
    async (request, reply) => {
      const col = request.params.type === 'reels' ? 'reels' : 'posts';
      if (!ObjectId.isValid(request.params.id)) {
        return reply.status(400).send({ error: { code: 'invalid_id', message: 'Invalid ID' } });
      }
      const { core } = getDbs();
      await core.collection(col).updateOne(
        { _id: new ObjectId(request.params.id) },
        { $set: { deleted: false, deletedAt: null } }
      );
      await recordAuditLog({
        actor: request.admin!,
        action: `${col.slice(0, -1)}.restore`,
        targetType: col.slice(0, -1),
        targetId: request.params.id,
        ip: request.ip,
      });
      return reply.send({ ok: true });
    }
  );

  // GET /admin/bots
  app.get('/admin/bots', async (_request, reply) => {
    const { bots, core } = getDbs();
    const docs = await bots.collection('bots').find({}).sort({ createdAt: -1 }).limit(100).toArray().catch(() => []);
    const ownerIds = Array.from(new Set(docs.map((b) => String(b.ownerId || '')).filter(Boolean)));
    const owners = ownerIds.length
      ? await core
          .collection('profiles')
          .find({ userId: { $in: ownerIds } }, { projection: { userId: 1, username: 1, name: 1 } })
          .toArray()
      : [];
    const ownerMap = new Map(owners.map((o) => [o.userId, o]));

    return reply.send({
      bots: docs.map((b) => {
        const owner = ownerMap.get(String(b.ownerId || ''));
        return {
          id: b._id.toString(),
          name: b.name || b.username || 'Bot',
          description: b.description ?? null,
          avatarUrl: b.avatarUrl ?? null,
          ownerId: b.ownerId ?? null,
          ownerUsername: owner?.username ?? null,
          verified: Boolean(b.verified),
          disabled: Boolean(b.disabled),
          createdAt: toIso(b.createdAt),
        };
      }),
    });
  });

  // PATCH /admin/bots/:botId/verify
  app.patch<{ Params: { botId: string } }>('/admin/bots/:botId/verify', async (request, reply) => {
    if (!ObjectId.isValid(request.params.botId)) {
      return reply.status(400).send({ error: { code: 'invalid_id', message: 'Invalid bot ID' } });
    }
    const body = toggleSchema.parse(request.body);
    const { bots } = getDbs();
    await bots
      .collection('bots')
      .updateOne({ _id: new ObjectId(request.params.botId) }, { $set: { verified: body.value } });
    await recordAuditLog({
      actor: request.admin!,
      action: body.value ? 'bot.verify' : 'bot.unverify',
      targetType: 'bot',
      targetId: request.params.botId,
      ip: request.ip,
    });
    return reply.send({ ok: true, verified: body.value });
  });

  // PATCH /admin/bots/:botId/disable
  app.patch<{ Params: { botId: string } }>('/admin/bots/:botId/disable', async (request, reply) => {
    if (!ObjectId.isValid(request.params.botId)) {
      return reply.status(400).send({ error: { code: 'invalid_id', message: 'Invalid bot ID' } });
    }
    const body = toggleSchema.parse(request.body);
    const { bots } = getDbs();
    await bots
      .collection('bots')
      .updateOne({ _id: new ObjectId(request.params.botId) }, { $set: { disabled: body.value } });
    await recordAuditLog({
      actor: request.admin!,
      action: body.value ? 'bot.disable' : 'bot.enable',
      targetType: 'bot',
      targetId: request.params.botId,
      ip: request.ip,
    });
    return reply.send({ ok: true, disabled: body.value });
  });

  // GET /admin/voice/live
  app.get('/admin/voice/live', async (_request, reply) => {
    const participants = await fetchLiveVoiceUsers();
    const { core, spaces } = getDbs();

    const spaceIds = Array.from(new Set(participants.map((p) => p.spaceId).filter((id) => ObjectId.isValid(id))));
    const channelIds = Array.from(new Set(participants.map((p) => p.channelId).filter((id) => ObjectId.isValid(id))));
    const userIds = Array.from(new Set(participants.map((p) => p.userId).filter(Boolean)));

    const [spaceDocs, channelDocs, userDocs] = await Promise.all([
      spaceIds.length
        ? spaces.collection('spaces').find({ _id: { $in: spaceIds.map((id) => new ObjectId(id)) } }, { projection: { name: 1, iconKey: 1 } }).toArray()
        : [],
      channelIds.length
        ? spaces.collection('channels').find({ _id: { $in: channelIds.map((id) => new ObjectId(id)) } }, { projection: { name: 1 } }).toArray()
        : [],
      userIds.length
        ? core.collection('profiles').find({ userId: { $in: userIds } }, { projection: { userId: 1, username: 1, name: 1, avatarKey: 1 } }).toArray()
        : [],
    ]);

    const spaceMap = new Map(spaceDocs.map((s) => [s._id.toString(), s]));
    const channelMap = new Map(channelDocs.map((c) => [c._id.toString(), c]));
    const userMap = new Map(userDocs.map((u) => [u.userId, u]));

    const roomMap = new Map<
      string,
      {
        spaceId: string;
        spaceName: string;
        spaceIconUrl: string | null;
        channelId: string;
        channelName: string;
        participants: Array<{
          userId: string;
          username: string;
          name: string | null;
          avatarUrl: string | null;
          muted: boolean;
          deafened: boolean;
        }>;
      }
    >();

    for (const p of participants) {
      const key = `${p.spaceId}:${p.channelId}`;
      const existing = roomMap.get(key) || {
        spaceId: p.spaceId,
        spaceName: spaceMap.get(p.spaceId)?.name || 'Space',
        spaceIconUrl: resolveMediaUrl(spaceMap.get(p.spaceId)?.iconKey),
        channelId: p.channelId,
        channelName: channelMap.get(p.channelId)?.name || 'Voice',
        participants: [] as Array<{
          userId: string;
          username: string;
          name: string | null;
          avatarUrl: string | null;
          muted: boolean;
          deafened: boolean;
        }>,
      };
      const u = userMap.get(p.userId);
      existing.participants.push({
        userId: p.userId,
        username: u?.username || 'user',
        name: u?.name ?? null,
        avatarUrl: resolveMediaUrl(u?.avatarKey),
        muted: Boolean(p.muted),
        deafened: Boolean(p.deafened),
      });
      roomMap.set(key, existing);
    }

    return reply.send({
      totalParticipants: participants.length,
      rooms: Array.from(roomMap.values()).sort((a, b) => b.participants.length - a.participants.length),
    });
  });

  // GET /admin/system/health
  app.get('/admin/system/health', async (_request, reply) => {
    const services = [
      { name: 'auth-service', url: `${config.authUrl}/health` },
      { name: 'core-backend', url: `${config.coreUrl}/health` },
      { name: 'chat-service', url: `${config.chatUrl}/health` },
      { name: 'voice-service', url: `${config.voiceUrl}/health` },
      { name: 'spaces-service', url: `${config.spacesUrl}/health` },
      { name: 'recommendation', url: `${config.recommendationUrl}/health` },
      { name: 'notifications', url: `${config.notificationsUrl}/health` },
      { name: 'bot-gateway', url: `${config.botGatewayUrl}/health` },
    ];

    const checks = await Promise.all(
      services.map(async (svc) => {
        const start = Date.now();
        try {
          const res = await fetch(svc.url, { signal: AbortSignal.timeout(2500) });
          return {
            name: svc.name,
            status: res.ok ? 'healthy' : 'degraded',
            httpCode: res.status,
            latencyMs: Date.now() - start,
          };
        } catch {
          return {
            name: svc.name,
            status: 'down',
            httpCode: null,
            latencyMs: Date.now() - start,
          };
        }
      })
    );

    const { redis } = getDbs();
    let redisInfo: { status: string; dbSize: number; usedMemoryHuman: string; connectedClients: number } = {
      status: 'down',
      dbSize: 0,
      usedMemoryHuman: 'N/A',
      connectedClients: 0,
    };
    try {
      const [dbSize, infoStr] = await Promise.all([redis.dbsize(), redis.info()]);
      const memMatch = infoStr.match(/used_memory_human:([^\r\n]+)/);
      const clientMatch = infoStr.match(/connected_clients:(\d+)/);
      redisInfo = {
        status: 'healthy',
        dbSize,
        usedMemoryHuman: memMatch?.[1]?.trim() || 'N/A',
        connectedClients: Number(clientMatch?.[1] || 0),
      };
    } catch {
      // Leave down
    }

    return reply.send({
      checkedAt: new Date().toISOString(),
      services: [
        ...checks,
        { name: 'admin-api', status: 'healthy', httpCode: 200, latencyMs: 1 },
      ],
      redis: redisInfo,
    });
  });

  // GET /admin/audit-logs
  app.get<{ Querystring: { limit?: string } }>('/admin/audit-logs', async (request, reply) => {
    const { core } = getDbs();
    const limit = Math.min(200, Math.max(1, Number(request.query?.limit || 100)));
    const docs = await core
      .collection('admin_audit_logs')
      .find({})
      .sort({ createdAt: -1 })
      .limit(limit)
      .toArray();
    return reply.send({
      logs: docs.map((l) => ({
        id: l._id.toString(),
        actorId: l.actorId,
        actorUsername: l.actorUsername,
        actorName: l.actorName,
        action: l.action,
        targetType: l.targetType,
        targetId: l.targetId,
        details: l.details ?? {},
        ip: l.ip ?? null,
        createdAt: toIso(l.createdAt),
      })),
    });
  });

  // GET /admin/export/:resource (users | spaces | audit-logs)
  app.get<{ Params: { resource: string } }>('/admin/export/:resource', async (request, reply) => {
    const { core, spaces } = getDbs();
    const resource = request.params.resource;
    let csv = '';

    if (resource === 'users') {
      const docs = await core.collection('profiles').find({}).sort({ createdAt: -1 }).limit(5000).toArray();
      csv = toCsv(
        ['userId', 'username', 'name', 'verified', 'isBanned', 'isPrivate', 'isAdmin', 'followers', 'following', 'createdAt'],
        docs.map((u) => [
          u.userId,
          u.username,
          u.name || '',
          Boolean(u.verified),
          Boolean(u.isBanned),
          Boolean(u.isPrivate),
          Boolean(u.isAdmin),
          u.followerCount ?? 0,
          u.followingCount ?? 0,
          toIso(u.createdAt) || '',
        ])
      );
    } else if (resource === 'spaces') {
      const docs = await spaces.collection('spaces').find({}).sort({ memberCount: -1 }).limit(5000).toArray();
      csv = toCsv(
        ['spaceId', 'name', 'visibility', 'category', 'verified', 'memberCount', 'ownerId', 'createdAt'],
        docs.map((s) => [
          s._id.toString(),
          s.name,
          s.visibility ?? 'unlisted',
          s.category ?? '',
          Boolean(s.verified),
          s.memberCount ?? 0,
          s.ownerId ?? '',
          toIso(s.createdAt) || '',
        ])
      );
    } else if (resource === 'audit-logs') {
      const docs = await core.collection('admin_audit_logs').find({}).sort({ createdAt: -1 }).limit(5000).toArray();
      csv = toCsv(
        ['id', 'actorUsername', 'action', 'targetType', 'targetId', 'ip', 'createdAt'],
        docs.map((l) => [
          l._id.toString(),
          l.actorUsername ?? '',
          l.action ?? '',
          l.targetType ?? '',
          l.targetId ?? '',
          l.ip ?? '',
          toIso(l.createdAt) || '',
        ])
      );
    } else {
      return reply.status(400).send({ error: { code: 'invalid_resource', message: 'Unknown export resource' } });
    }

    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="nebron-${resource}.csv"`);
    return reply.send(csv);
  });

  // GET /admin/config — Platform-wide live runtime configuration
  app.get('/admin/config', async (_request, reply) => {
    const { core, redis } = getDbs();
    const doc = await core.collection('platform_config').findOne({ _id: 'global' as any });
    const config = mergeWithDefaults(doc?.values);
    // Keep Redis mirror hydrated if missing
    await redis.set(PLATFORM_CONFIG_REDIS_KEY, JSON.stringify(config)).catch(() => undefined);
    return reply.send({
      config,
      defaults: DEFAULT_PLATFORM_CONFIG,
      updatedAt: toIso(doc?.updatedAt),
      updatedBy: doc?.updatedBy || null,
    });
  });

  // PATCH /admin/config — Deep-merge, validate, persist to Mongo + Redis, audit log
  app.patch('/admin/config', async (request, reply) => {
    const parsed = partialPlatformConfigSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: {
          code: 'invalid_config',
          message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        },
      });
    }

    const { core, redis } = getDbs();
    const existingDoc = await core.collection('platform_config').findOne({ _id: 'global' as any });
    const prev = mergeWithDefaults(existingDoc?.values);

    const merged: Record<string, any> = {};
    for (const section of Object.keys(DEFAULT_PLATFORM_CONFIG) as PlatformConfigSection[]) {
      merged[section] = {
        ...prev[section],
        ...(parsed.data[section] || {}),
      };
    }

    const validated = platformConfigSchema.safeParse(merged);
    if (!validated.success) {
      return reply.status(400).send({
        error: {
          code: 'invalid_config',
          message: validated.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        },
      });
    }

    const next = validated.data;
    if (next.reels.minDurationSeconds > next.reels.maxDurationSeconds) {
      return reply.status(400).send({
        error: {
          code: 'invalid_config',
          message: 'reels.minDurationSeconds cannot exceed reels.maxDurationSeconds',
        },
      });
    }

    const diff = computeConfigDiff(prev, next);
    const now = new Date();
    const actor = request.admin!;
    await core.collection('platform_config').updateOne(
      { _id: 'global' as any },
      {
        $set: {
          values: next,
          updatedAt: now,
          updatedBy: actor.username || actor.userId,
        },
      },
      { upsert: true }
    );

    const serialized = JSON.stringify(next);
    await redis.set(PLATFORM_CONFIG_REDIS_KEY, serialized).catch(() => undefined);
    await redis.publish(PLATFORM_CONFIG_CHANNEL, serialized).catch(() => undefined);

    if (Object.keys(diff).length > 0) {
      await recordAuditLog({
        actor: request.admin!,
        action: 'config.update',
        targetType: 'platform_config',
        targetId: 'global',
        details: { changedKeys: Object.keys(diff), diff },
        ip: request.ip,
      });
    }

    return reply.send({
      config: next,
      defaults: DEFAULT_PLATFORM_CONFIG,
      updatedAt: now.toISOString(),
      updatedBy: actor.username || actor.userId,
      changedCount: Object.keys(diff).length,
    });
  });

  // POST /admin/config/reset — Reset all or a single section to defaults
  app.post('/admin/config/reset', async (request, reply) => {
    const body = (request.body || {}) as { section?: string };
    const section = body.section as PlatformConfigSection | undefined;
    if (section && !Object.prototype.hasOwnProperty.call(DEFAULT_PLATFORM_CONFIG, section)) {
      return reply.status(400).send({
        error: { code: 'invalid_section', message: `Unknown config section: ${section}` },
      });
    }

    const { core, redis } = getDbs();
    const existingDoc = await core.collection('platform_config').findOne({ _id: 'global' as any });
    const prev = mergeWithDefaults(existingDoc?.values);
    const next = section
      ? { ...prev, [section]: { ...DEFAULT_PLATFORM_CONFIG[section] } }
      : { ...DEFAULT_PLATFORM_CONFIG };

    const now = new Date();
    const actor = request.admin!;
    await core.collection('platform_config').updateOne(
      { _id: 'global' as any },
      {
        $set: {
          values: next,
          updatedAt: now,
          updatedBy: actor.username || actor.userId,
        },
      },
      { upsert: true }
    );

    const serialized = JSON.stringify(next);
    await redis.set(PLATFORM_CONFIG_REDIS_KEY, serialized).catch(() => undefined);
    await redis.publish(PLATFORM_CONFIG_CHANNEL, serialized).catch(() => undefined);

    await recordAuditLog({
      actor: request.admin!,
      action: 'config.reset',
      targetType: 'platform_config',
      targetId: section || 'global',
      details: { section: section || 'all' },
      ip: request.ip,
    });

    return reply.send({
      config: next,
      defaults: DEFAULT_PLATFORM_CONFIG,
      updatedAt: now.toISOString(),
      updatedBy: actor.username || actor.userId,
    });
  });

  // Helper to load all 3 plans (Mongo -> defaults) & mirror to Redis
  async function loadAllPlans(): Promise<{ plans: PremiumPlan[]; updatedAt: string | null }> {
    const { core, redis } = getDbs();
    const docs = await core.collection('premium_plans').find({}).toArray();
    const byId = new Map<string, any>();
    let latestMs = 0;
    for (const d of docs) {
      byId.set(String(d._id), d);
      if (d.updatedAt instanceof Date && d.updatedAt.getTime() > latestMs) {
        latestMs = d.updatedAt.getTime();
      }
    }
    const plans = PLAN_IDS.map((id) => mergePlanWithDefault(id, byId.get(id)?.data));
    await redis.set(PREMIUM_PLANS_REDIS_KEY, JSON.stringify(plans)).catch(() => undefined);
    return { plans, updatedAt: latestMs > 0 ? new Date(latestMs).toISOString() : null };
  }

  // GET /admin/plans — Full plans catalog + MRR & subscriber stats
  app.get('/admin/plans', async (_request, reply) => {
    const { core } = getDbs();
    const { plans, updatedAt } = await loadAllPlans();
    const now = new Date();
    const activeSubs = await core
      .collection('user_subscriptions')
      .find({
        status: 'active',
        $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
      })
      .sort({ updatedAt: -1 })
      .limit(200)
      .toArray();

    const planMap = new Map(plans.map((p) => [p.id, p]));
    let crystelLiteCount = 0;
    let crystelCount = 0;
    let mrrInr = 0;
    let mrrUsd = 0;
    for (const s of activeSubs) {
      const p = planMap.get(s.planId);
      if (s.planId === 'crystel_lite') crystelLiteCount++;
      if (s.planId === 'crystel') crystelCount++;
      if (p && s.billingCycle !== 'lifetime') {
        const monthlyInr = s.billingCycle === 'yearly' ? p.yearlyPriceInr / 12 : p.monthlyPriceInr;
        const monthlyUsd = s.billingCycle === 'yearly' ? p.yearlyPriceUsd / 12 : p.monthlyPriceUsd;
        mrrInr += monthlyInr;
        mrrUsd += monthlyUsd;
      }
    }

    const userIds = activeSubs.map((s) => s.userId);
    const profiles = userIds.length
      ? await core
          .collection('profiles')
          .find({ userId: { $in: userIds } })
          .project({ userId: 1, username: 1, name: 1, avatarKey: 1, verified: 1 })
          .toArray()
      : [];
    const profileMap = new Map(profiles.map((pr) => [pr.userId, pr]));

    return reply.send({
      plans,
      defaults: PLAN_IDS.map((id) => DEFAULT_PREMIUM_PLANS[id]),
      updatedAt,
      stats: {
        crystelLiteCount,
        crystelCount,
        totalPaid: crystelLiteCount + crystelCount,
        mrrInr: Math.round(mrrInr),
        mrrUsd: Number(mrrUsd.toFixed(2)),
      },
      subscribers: activeSubs.map((s) => {
        const pr = profileMap.get(s.userId);
        return {
          userId: s.userId,
          username: pr?.username || s.userId,
          name: pr?.name || null,
          avatarUrl: resolveMediaUrl(pr?.avatarKey),
          planId: s.planId,
          billingCycle: s.billingCycle,
          status: s.status,
          grantedBy: s.grantedBy || null,
          note: s.note || '',
          startedAt: toIso(s.startedAt),
          expiresAt: toIso(s.expiresAt),
        };
      }),
    });
  });

  // PUT /admin/plans/:id — Customize Free / Crystel Lite / Crystel
  app.put<{ Params: { id: string } }>('/admin/plans/:id', async (request, reply) => {
    const planId = request.params.id as PlanId;
    if (!PLAN_IDS.includes(planId)) {
      return reply.status(400).send({ error: { code: 'invalid_plan', message: 'Unknown plan id' } });
    }
    const parsed = updatePremiumPlanSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: {
          code: 'invalid_plan_config',
          message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        },
      });
    }

    const { core } = getDbs();
    const existing = await core.collection('premium_plans').findOne({ _id: planId as any });
    const prev = mergePlanWithDefault(planId, existing?.data);
    const next = mergePlanWithDefault(planId, {
      ...prev,
      ...parsed.data,
      limits: {
        ...prev.limits,
        ...(parsed.data.limits || {}),
      },
    });

    const now = new Date();
    const actor = request.admin!;
    await core.collection('premium_plans').updateOne(
      { _id: planId as any },
      {
        $set: {
          data: next,
          updatedAt: now,
          updatedBy: actor.username || actor.userId,
        },
      },
      { upsert: true }
    );

    const { plans } = await loadAllPlans();
    await recordAuditLog({
      actor,
      action: 'plan.update',
      targetType: 'premium_plan',
      targetId: planId,
      details: { name: next.name, monthlyPriceInr: next.monthlyPriceInr, monthlyPriceUsd: next.monthlyPriceUsd },
      ip: request.ip,
    });

    return reply.send({ plan: next, plans, updatedAt: now.toISOString() });
  });

  // POST /admin/plans/:id/reset — Reset a plan to defaults
  app.post<{ Params: { id: string } }>('/admin/plans/:id/reset', async (request, reply) => {
    const planId = request.params.id as PlanId;
    if (!PLAN_IDS.includes(planId)) {
      return reply.status(400).send({ error: { code: 'invalid_plan', message: 'Unknown plan id' } });
    }
    const { core } = getDbs();
    const next = DEFAULT_PREMIUM_PLANS[planId];
    const now = new Date();
    const actor = request.admin!;
    await core.collection('premium_plans').updateOne(
      { _id: planId as any },
      {
        $set: {
          data: next,
          updatedAt: now,
          updatedBy: actor.username || actor.userId,
        },
      },
      { upsert: true }
    );

    const { plans } = await loadAllPlans();
    await recordAuditLog({
      actor,
      action: 'plan.reset',
      targetType: 'premium_plan',
      targetId: planId,
      ip: request.ip,
    });
    return reply.send({ plan: next, plans, updatedAt: now.toISOString() });
  });

  // POST /admin/subscriptions/grant — Grant/upgrade a user to Crystel Lite or Crystel
  app.post('/admin/subscriptions/grant', async (request, reply) => {
    const parsed = grantSubscriptionSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: {
          code: 'invalid_subscription',
          message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        },
      });
    }

    const { core, redis } = getDbs();
    const { userId, planId, billingCycle, durationDays, note } = parsed.data;
    const profile = await core.collection('profiles').findOne({ userId });
    if (!profile) {
      return reply.status(404).send({ error: { code: 'user_not_found', message: 'User not found' } });
    }

    const now = new Date();
    let expiresAt: Date | null = null;
    if (billingCycle === 'monthly') expiresAt = new Date(now.getTime() + 30 * 86_400_000);
    else if (billingCycle === 'yearly') expiresAt = new Date(now.getTime() + 365 * 86_400_000);
    else if (billingCycle === 'custom') expiresAt = new Date(now.getTime() + (durationDays || 30) * 86_400_000);

    const actor = request.admin!;
    await core.collection('user_subscriptions').updateOne(
      { userId },
      {
        $set: {
          userId,
          planId,
          billingCycle,
          status: 'active',
          grantedBy: actor.username || actor.userId,
          note: note || '',
          startedAt: now,
          expiresAt,
          updatedAt: now,
        },
      },
      { upsert: true }
    );

    await core.collection('profiles').updateOne(
      { userId },
      { $set: { premiumPlan: planId, premiumUntil: expiresAt, updatedAt: now } }
    );
    await redis
      .set(
        `user:plan:${userId}`,
        JSON.stringify({ planId, expiresAt: expiresAt ? expiresAt.toISOString() : null }),
        'EX',
        300
      )
      .catch(() => undefined);

    await recordAuditLog({
      actor,
      action: 'subscription.grant',
      targetType: 'user',
      targetId: userId,
      details: { planId, billingCycle, expiresAt: expiresAt?.toISOString() || 'lifetime' },
      ip: request.ip,
    });

    return reply.send({ ok: true, userId, planId, billingCycle, expiresAt: expiresAt?.toISOString() || null });
  });

  // POST /admin/subscriptions/:userId/revoke — Revert user back to Free
  app.post<{ Params: { userId: string } }>('/admin/subscriptions/:userId/revoke', async (request, reply) => {
    const { userId } = request.params;
    const { core, redis } = getDbs();
    const now = new Date();
    const actor = request.admin!;

    await core.collection('user_subscriptions').updateOne(
      { userId },
      { $set: { status: 'revoked', revokedBy: actor.username || actor.userId, revokedAt: now, updatedAt: now } }
    );
    await core.collection('profiles').updateOne(
      { userId },
      { $set: { premiumPlan: 'free', premiumUntil: null, updatedAt: now } }
    );
    await redis.del(`user:plan:${userId}`).catch(() => undefined);

    await recordAuditLog({
      actor,
      action: 'subscription.revoke',
      targetType: 'user',
      targetId: userId,
      ip: request.ip,
    });

    return reply.send({ ok: true, userId, planId: 'free' });
  });

  // GET /admin/reels-ml — Proxy detailed Reels ML metrics & graphs from recommendation-service
  app.get<{ Querystring: { days?: string } }>('/admin/reels-ml', async (request, reply) => {
    const days = Math.min(90, Math.max(7, Number(request.query?.days) || 14));
    try {
      const res = await fetch(`${config.recommendationUrl}/admin/reels-ml?days=${days}`, {
        headers: { 'x-internal-token': config.internalToken },
        signal: AbortSignal.timeout(8000),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        return reply.status(res.status).send(body);
      }
      return reply.send(body);
    } catch (err) {
      return reply.status(503).send({
        error: {
          code: 'recommendation_unavailable',
          message: err instanceof Error ? err.message : 'Recommendation service unavailable',
        },
      });
    }
  });

  // POST /admin/reels-ml/backfill-embeddings — Trigger Xenova embedding backfill
  app.post('/admin/reels-ml/backfill-embeddings', async (request, reply) => {
    try {
      const res = await fetch(`${config.recommendationUrl}/admin/reels-ml/backfill-embeddings`, {
        method: 'POST',
        headers: { 'x-internal-token': config.internalToken },
        signal: AbortSignal.timeout(60000),
      });
      const body = await res.json().catch(() => ({}));
      await recordAuditLog({
        actor: request.admin!,
        action: 'reels_ml.backfill_embeddings',
        targetType: 'ml',
        targetId: 'reels',
        details: body as Record<string, unknown>,
        ip: request.ip,
      });
      return reply.status(res.status).send(body);
    } catch (err) {
      return reply.status(503).send({
        error: {
          code: 'recommendation_unavailable',
          message: err instanceof Error ? err.message : 'Failed to run embeddings backfill',
        },
      });
    }
  });
};
