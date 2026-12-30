import crypto from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { config } from '../config.js';
import { getDbs } from '../db.js';
import { recordAuditLog as writeAuditLog, requireAdmin } from '../auth.js';
import type { FastifyRequest } from 'fastify';

function recordAuditLog(
  request: FastifyRequest,
  action: string,
  targetType: string,
  targetId: string,
  details?: Record<string, unknown>
) {
  return writeAuditLog({
    actor: request.admin!,
    action,
    targetType,
    targetId,
    details,
    ip: request.ip,
  });
}
import { escapeRegex, resolveMediaUrl, toIso } from '../utils.js';

export type AdminRole = 'super_admin' | 'moderator' | 'support' | 'analyst';

const ROLE_WRITE_ACCESS: Record<AdminRole, Set<string>> = {
  super_admin: new Set(['rbac', 'destructive', 'moderation', 'support', 'announce', 'voice', 'bots']),
  moderator: new Set(['moderation', 'voice', 'bots']),
  support: new Set(['support']),
  analyst: new Set([]),
};

async function getAdminRole(userId: string): Promise<AdminRole> {
  if (!userId || userId === 'system' || config.adminUserIds.has(userId)) return 'super_admin';
  const { core } = getDbs();
  const doc = await core.collection('admin_roles').findOne({ userId }).catch(() => null);
  const r = doc?.role;
  if (r === 'super_admin' || r === 'moderator' || r === 'support' || r === 'analyst') {
    return r;
  }
  return 'super_admin';
}

function hasCapability(role: AdminRole, cap: string): boolean {
  return ROLE_WRITE_ACCESS[role]?.has(cap) ?? false;
}

const ANNOUNCEMENTS_REDIS_KEY = 'nebron:announcements:active';

async function syncActiveAnnouncementsCache() {
  try {
    const { core, redis } = getDbs();
    const now = new Date();
    const docs = await core
      .collection('admin_announcements')
      .find({
        active: true,
        $or: [{ expiresAt: null }, { expiresAt: { $exists: false } }, { expiresAt: { $gt: now } }],
      })
      .sort({ createdAt: -1 })
      .limit(10)
      .toArray();
    await redis.set(
      ANNOUNCEMENTS_REDIS_KEY,
      JSON.stringify(
        docs.map((d) => ({
          id: d._id.toString(),
          title: d.title,
          message: d.message,
          severity: d.severity,
          audience: d.audience,
          dismissible: Boolean(d.dismissible),
          ctaLabel: d.ctaLabel || null,
          ctaUrl: d.ctaUrl || null,
          createdAt: toIso(d.createdAt),
          expiresAt: toIso(d.expiresAt),
        }))
      )
    );
  } catch {
    // non-fatal
  }
}

export const publicAnnouncementsRoutes: FastifyPluginAsync = async (app) => {
  app.get('/public/announcements', async (request, reply) => {
    const audience = String((request.query as { audience?: string })?.audience || 'all').toLowerCase();
    const { core, redis } = getDbs();
    let list: any[] = [];
    try {
      const cached = await redis.get(ANNOUNCEMENTS_REDIS_KEY);
      if (cached) {
        list = JSON.parse(cached) as any[];
      }
    } catch {
      list = [];
    }
    if (list.length === 0) {
      const now = new Date();
      const docs = await core
        .collection('admin_announcements')
        .find({
          active: true,
          $or: [{ expiresAt: null }, { expiresAt: { $exists: false } }, { expiresAt: { $gt: now } }],
        })
        .sort({ createdAt: -1 })
        .limit(10)
        .toArray();
      list = docs.map((d) => ({
        id: d._id.toString(),
        title: d.title,
        message: d.message,
        severity: d.severity,
        audience: d.audience,
        dismissible: Boolean(d.dismissible),
        ctaLabel: d.ctaLabel || null,
        ctaUrl: d.ctaUrl || null,
        createdAt: toIso(d.createdAt),
        expiresAt: toIso(d.expiresAt),
      }));
    }
    const filtered = list.filter((a) => !a.audience || a.audience === 'all' || a.audience === audience);
    return reply.send({ announcements: filtered });
  });
};

export const adminAdvancedRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', requireAdmin);

  const requireCap = async (userId: string, cap: string, reply: any): Promise<boolean> => {
    const role = await getAdminRole(userId);
    if (!hasCapability(role, cap)) {
      reply.status(403).send({
        error: { code: 'forbidden', message: `Role "${role}" lacks "${cap}" permission.` },
      });
      return false;
    }
    return true;
  };

  // Current admin role & capabilities
  app.get('/admin/me/role', async (request, reply) => {
    const role = await getAdminRole(request.admin!.userId);
    return reply.send({
      userId: request.admin!.userId,
      role,
      capabilities: Array.from(ROLE_WRITE_ACCESS[role]),
    });
  });

  // 1. GLOBAL SEARCH (⌘K Command Palette)
  app.get<{ Querystring: { q?: string } }>('/admin/search', async (request, reply) => {
    const q = (request.query?.q || '').trim();
    if (!q) return reply.send({ users: [], spaces: [], bots: [], reports: [] });

    const { core, spaces, bots } = getDbs();
    const re = new RegExp(escapeRegex(q), 'i');

    const [userDocs, spaceDocs, botDocs, reportDocs] = await Promise.all([
      core
        .collection('profiles')
        .find({ $or: [{ username: re }, { name: re }, { userId: re }, { signupSpaceName: re }] })
        .limit(6)
        .toArray()
        .catch(() => []),
      spaces
        .collection('spaces')
        .find({ $or: [{ name: re }, { description: re }] })
        .limit(6)
        .toArray()
        .catch(() => []),
      bots
        .collection('bots')
        .find({ $or: [{ name: re }, { description: re }] })
        .limit(6)
        .toArray()
        .catch(() => []),
      core
        .collection('reports')
        .find({ $or: [{ reason: re }, { details: re }, { targetId: re }] })
        .limit(5)
        .toArray()
        .catch(() => []),
    ]);

    return reply.send({
      users: userDocs.map((u) => ({
        userId: u.userId,
        username: u.username,
        name: u.name ?? null,
        avatarUrl: resolveMediaUrl(u.avatarKey),
        verified: Boolean(u.verified),
        isBanned: Boolean(u.isBanned),
      })),
      spaces: spaceDocs.map((s) => ({
        id: s._id.toString(),
        name: s.name,
        iconUrl: resolveMediaUrl(s.iconKey),
        memberCount: s.memberCount ?? 0,
        verified: Boolean(s.verified),
      })),
      bots: botDocs.map((b) => ({
        botId: b._id.toString(),
        name: b.name,
        avatarUrl: resolveMediaUrl(b.avatarUrl),
        verified: Boolean(b.isVerified),
        disabled: Boolean(b.disabled),
      })),
      reports: reportDocs.map((r) => ({
        id: r._id.toString(),
        targetType: r.targetType || 'unknown',
        targetId: r.targetId || '',
        reason: r.reason || '',
        status: r.status || 'open',
      })),
    });
  });

  // 2. USER 360° INSPECTOR
  app.get<{ Params: { userId: string } }>('/admin/users/:userId/detail', async (request, reply) => {
    const { userId } = request.params;
    const { core, spaces, auth } = getDbs();

    const profile = await core.collection('profiles').findOne({ userId });
    if (!profile) {
      return reply.status(404).send({ error: { code: 'not_found', message: 'User not found' } });
    }

    const [
      authUser,
      sessions,
      memberships,
      sub,
      postCount,
      reelCount,
      storyCount,
      reportsAgainst,
      notes,
      adminRoleDoc,
    ] = await Promise.all([
      auth
        .collection('users')
        .findOne(
          { $or: [{ id: userId }, { userId }] },
          { projection: { email: 1, role: 1, createdAt: 1, lastLoginAt: 1, zenuxsUserId: 1 } }
        )
        .catch(() => null),
      auth
        .collection('sessions')
        .find({ userId })
        .sort({ lastActiveAt: -1, lastUsedAt: -1, createdAt: -1 })
        .limit(20)
        .toArray()
        .catch(() => []),
      spaces
        .collection('members')
        .find({ userId })
        .limit(30)
        .toArray()
        .catch(() => []),
      core
        .collection('user_subscriptions')
        .findOne({ userId, active: { $ne: false } }, { sort: { updatedAt: -1, createdAt: -1 } })
        .catch(() => null),
      core.collection('posts').countDocuments({ authorId: userId, deleted: { $ne: true } }).catch(() => 0),
      core.collection('reels').countDocuments({ authorId: userId, deleted: { $ne: true } }).catch(() => 0),
      core.collection('stories').countDocuments({ authorId: userId, deleted: { $ne: true } }).catch(() => 0),
      core
        .collection('reports')
        .find({ $or: [{ targetId: userId }, { targetOwnerId: userId }] })
        .sort({ createdAt: -1 })
        .limit(10)
        .toArray()
        .catch(() => []),
      core
        .collection('admin_notes')
        .find({ targetType: 'user', targetId: userId })
        .sort({ createdAt: -1 })
        .limit(25)
        .toArray()
        .catch(() => []),
      core.collection('admin_roles').findOne({ userId }).catch(() => null),
    ]);

    const spaceIds = memberships
      .map((m) => String(m.spaceId || ''))
      .filter((id) => ObjectId.isValid(id))
      .map((id) => new ObjectId(id));
    if (profile.signupSpaceId && !profile.signupSpaceName && ObjectId.isValid(String(profile.signupSpaceId))) {
      spaceIds.push(new ObjectId(String(profile.signupSpaceId)));
    }
    const spaceDocs =
      spaceIds.length > 0
        ? await spaces
            .collection('spaces')
            .find({ _id: { $in: spaceIds } }, { projection: { name: 1, iconKey: 1, memberCount: 1, verified: 1 } })
            .toArray()
            .catch(() => [])
        : [];
    const spaceMap = new Map(spaceDocs.map((s) => [s._id.toString(), s]));

    return reply.send({
      user: {
        userId: profile.userId,
        username: profile.username,
        name: profile.name ?? null,
        bio: profile.bio ?? null,
        email: authUser?.email ?? profile.email ?? null,
        avatarUrl: resolveMediaUrl(profile.avatarKey),
        verified: Boolean(profile.verified),
        isBanned: Boolean(profile.isBanned),
        banReason: profile.banReason ?? null,
        suspendedUntil: toIso(profile.suspendedUntil),
        suspendReason: profile.suspendReason ?? null,
        isPrivate: Boolean(profile.isPrivate),
        isAdmin: Boolean(profile.isAdmin),
        adminRole: adminRoleDoc?.role ?? (profile.isAdmin ? 'super_admin' : null),
        followerCount: profile.followerCount ?? 0,
        followingCount: profile.followingCount ?? 0,
        connectedAccounts: Array.isArray(profile.connectedAccounts) ? profile.connectedAccounts : [],
        signupPlatform: profile.signupPlatform ?? null,
        signupReferrer: profile.signupReferrer ?? null,
        signupInviteCode: profile.signupInviteCode ?? null,
        signupSpaceId: profile.signupSpaceId ?? null,
        signupSpaceName:
          profile.signupSpaceName ??
          (profile.signupSpaceId ? spaceMap.get(String(profile.signupSpaceId))?.name ?? null : null),
        signupAttributedAt: toIso(profile.signupAttributedAt),
        createdAt: toIso(profile.createdAt ?? authUser?.createdAt),
        lastLoginAt: toIso(authUser?.lastLoginAt),
      },
      stats: { posts: postCount, reels: reelCount, stories: storyCount, spaces: memberships.length },
      subscription: sub
        ? {
            planId: sub.planId,
            billingCycle: sub.billingCycle ?? null,
            expiresAt: toIso(sub.expiresAt),
            grantedBy: sub.grantedBy ?? null,
            active: sub.active !== false,
          }
        : null,
      sessions: sessions.map((s) => ({
        id: s._id.toString(),
        userAgent: s.userAgent ?? null,
        ip: s.ip ?? null,
        createdAt: toIso(s.createdAt),
        lastUsedAt: toIso(s.lastActiveAt ?? s.lastUsedAt ?? s.updatedAt),
        expiresAt: toIso(s.expiresAt),
      })),
      spaces: memberships.map((m) => {
        const sd = spaceMap.get(String(m.spaceId || ''));
        return {
          spaceId: String(m.spaceId || ''),
          name: sd?.name ?? String(m.spaceId || ''),
          iconUrl: resolveMediaUrl(sd?.iconKey),
          memberCount: sd?.memberCount ?? 0,
          verified: Boolean(sd?.verified),
          joinedAt: toIso(m.joinedAt ?? m.createdAt),
        };
      }),
      reports: reportsAgainst.map((r) => ({
        id: r._id.toString(),
        reason: r.reason || 'Reported',
        targetType: r.targetType || 'user',
        status: r.status || 'open',
        createdAt: toIso(r.createdAt),
      })),
      notes: notes.map((n) => ({
        id: n._id.toString(),
        authorUsername: n.authorUsername || 'admin',
        text: n.text,
        createdAt: toIso(n.createdAt),
      })),
    });
  });

  app.post<{ Params: { userId: string } }>('/admin/users/:userId/revoke-sessions', async (request, reply) => {
    if (!(await requireCap(request.admin!.userId, 'moderation', reply))) return;
    const { userId } = request.params;
    const { auth } = getDbs();
    const res = await auth.collection('sessions').deleteMany({ userId });
    await recordAuditLog(request, 'user.revoke_sessions', 'user', userId, { deletedCount: res.deletedCount });
    return reply.send({ ok: true, revoked: res.deletedCount });
  });

  app.patch<{ Params: { userId: string } }>('/admin/users/:userId/suspend', async (request, reply) => {
    if (!(await requireCap(request.admin!.userId, 'moderation', reply))) return;
    const body = z
      .object({
        hours: z.number().min(0).max(24 * 365).nullable(),
        reason: z.string().max(400).optional(),
      })
      .parse(request.body ?? {});
    const { userId } = request.params;
    const { core } = getDbs();
    const suspendedUntil =
      body.hours && body.hours > 0 ? new Date(Date.now() + body.hours * 3600 * 1000) : null;
    await core.collection('profiles').updateOne(
      { userId },
      {
        $set: {
          suspendedUntil,
          suspendReason: suspendedUntil ? body.reason || null : null,
          updatedAt: new Date(),
        },
      }
    );
    await recordAuditLog(request, suspendedUntil ? 'user.suspend' : 'user.unsuspend', 'user', userId, {
      hours: body.hours,
      suspendedUntil: toIso(suspendedUntil),
      reason: body.reason || null,
    });
    return reply.send({ ok: true, suspendedUntil: toIso(suspendedUntil) });
  });

  app.post<{ Params: { userId: string } }>('/admin/users/:userId/notes', async (request, reply) => {
    const { text } = z.object({ text: z.string().trim().min(1).max(1000) }).parse(request.body ?? {});
    const { userId } = request.params;
    const { core } = getDbs();
    const doc = {
      targetType: 'user',
      targetId: userId,
      authorId: request.admin!.userId,
      authorUsername: request.admin!.username,
      text,
      createdAt: new Date(),
    };
    const ins = await core.collection('admin_notes').insertOne(doc);
    await recordAuditLog(request, 'user.note.add', 'user', userId, { text: text.slice(0, 120) });
    return reply.status(201).send({
      note: { id: ins.insertedId.toString(), authorUsername: doc.authorUsername, text: doc.text, createdAt: toIso(doc.createdAt) },
    });
  });

  // 3. SPACE 360° INSPECTOR & INVITE MANAGEMENT
  app.get<{ Params: { spaceId: string } }>('/admin/spaces/:spaceId/detail', async (request, reply) => {
    const { spaceId } = request.params;
    if (!ObjectId.isValid(spaceId)) {
      return reply.status(400).send({ error: { code: 'invalid_id', message: 'Invalid spaceId' } });
    }
    const { core, spaces, bots } = getDbs();
    const oid = new ObjectId(spaceId);
    const space = await spaces.collection('spaces').findOne({ _id: oid });
    if (!space) {
      return reply.status(404).send({ error: { code: 'not_found', message: 'Space not found' } });
    }

    const [owner, channels, categories, rolesCount, invites, botInstalls, signupsViaSpace, bansCount, spaceDailyStats, spaceAuditLogs] =
      await Promise.all([
        space.ownerId
          ? core.collection('profiles').findOne({ userId: space.ownerId }, { projection: { userId: 1, username: 1, name: 1, avatarKey: 1, verified: 1 } }).catch(() => null)
          : null,
        spaces.collection('channels').find({ spaceId: { $in: [spaceId, oid] } }).toArray().catch(() => []),
        spaces.collection('categories').countDocuments({ spaceId: { $in: [spaceId, oid] } }).catch(() => 0),
        spaces.collection('roles').countDocuments({ spaceId: { $in: [spaceId, oid] } }).catch(() => 0),
        spaces.collection('invites').find({ spaceId: { $in: [spaceId, oid] } }).sort({ createdAt: -1 }).limit(50).toArray().catch(() => []),
        bots.collection('bot_installs').find({ targetId: spaceId, targetType: 'space' }).toArray().catch(() => []),
        core
          .collection('profiles')
          .find({ signupSpaceId: spaceId })
          .sort({ createdAt: -1 })
          .limit(30)
          .toArray()
          .catch(() => []),
        spaces.collection('bans').countDocuments({ spaceId: { $in: [spaceId, oid] } }).catch(() => 0),
        spaces.collection('space_daily_stats').find({ spaceId: { $in: [spaceId, oid] } }).sort({ date: -1 }).limit(30).toArray().catch(() => []),
        spaces.collection('space_audit_log').find({ spaceId: { $in: [spaceId, oid] } }).sort({ createdAt: -1 }).limit(20).toArray().catch(() => []),
      ]);

    const botIds = botInstalls
      .map((i) => String(i.botId || ''))
      .filter((id) => ObjectId.isValid(id))
      .map((id) => new ObjectId(id));
    const botDocs =
      botIds.length > 0
        ? await bots.collection('bots').find({ _id: { $in: botIds } }).toArray().catch(() => [])
        : [];

    return reply.send({
      space: {
        id: space._id.toString(),
        name: space.name,
        description: space.description ?? null,
        iconUrl: resolveMediaUrl(space.iconKey),
        bannerUrl: resolveMediaUrl(space.bannerKey),
        visibility: space.visibility ?? 'unlisted',
        category: space.category ?? null,
        verified: Boolean(space.verified),
        memberCount: space.memberCount ?? 0,
        ownerId: space.ownerId ?? null,
        createdAt: toIso(space.createdAt),
      },
      owner: owner
        ? {
            userId: owner.userId,
            username: owner.username,
            name: owner.name ?? null,
            avatarUrl: resolveMediaUrl(owner.avatarKey),
            verified: Boolean(owner.verified),
          }
        : null,
      stats: {
        channels: channels.length,
        textChannels: channels.filter((c) => {
          const k = String(c.kind || c.type || 'text');
          return k === 'text' || k === 'announcement' || k === 'forum';
        }).length,
        voiceChannels: channels.filter((c) => String(c.kind || c.type) === 'voice').length,
        categories,
        roles: rolesCount,
        bans: bansCount,
        signupsViaSpace: signupsViaSpace.length,
        voiceMinutes30d: Number(spaceDailyStats.reduce((a, d) => a + Number(d.voiceMinutes || 0), 0).toFixed(1)),
        messages30d: spaceDailyStats.reduce((a, d) => a + Number(d.messages?.total || 0), 0),
        joins30d: spaceDailyStats.reduce((a, d) => a + Number(d.joins || 0), 0),
        leaves30d: spaceDailyStats.reduce((a, d) => a + Number(d.leaves || 0), 0),
        reactions30d: spaceDailyStats.reduce((a, d) => a + Number(d.reactions || 0), 0),
      },
      dailyStats: [...spaceDailyStats].reverse().map((d) => ({
        date: String(d.date),
        label: String(d.date).slice(5),
        voiceMinutes: Number(Number(d.voiceMinutes || 0).toFixed(1)),
        messages: Number(d.messages?.total || 0),
        activeMembers: Number(d.members?.active || 0),
        joins: Number(d.joins || 0),
        leaves: Number(d.leaves || 0),
      })),
      recentAuditLogs: spaceAuditLogs.map((a) => ({
        id: a._id.toString(),
        action: String(a.action || ''),
        actorId: a.actorId ?? null,
        targetId: a.targetId ?? null,
        createdAt: toIso(a.createdAt),
      })),
      invites: invites.map((inv) => ({
        code: inv.code,
        creatorId: inv.creatorId ?? inv.createdBy ?? null,
        uses: inv.uses ?? 0,
        maxUses: inv.maxUses ?? null,
        expiresAt: toIso(inv.expiresAt),
        revokedAt: toIso(inv.revokedAt),
        createdAt: toIso(inv.createdAt),
      })),
      bots: botDocs.map((b) => ({
        botId: b._id.toString(),
        name: b.name,
        avatarUrl: resolveMediaUrl(b.avatarUrl),
        verified: Boolean(b.isVerified),
        disabled: Boolean(b.disabled),
      })),
      signups: signupsViaSpace.map((u) => ({
        userId: u.userId,
        username: u.username,
        name: u.name ?? null,
        avatarUrl: resolveMediaUrl(u.avatarKey),
        inviteCode: u.signupInviteCode ?? null,
        platform: u.signupPlatform ?? null,
        createdAt: toIso(u.createdAt),
      })),
    });
  });

  app.delete<{ Params: { spaceId: string; code: string } }>(
    '/admin/spaces/:spaceId/invites/:code',
    async (request, reply) => {
      if (!(await requireCap(request.admin!.userId, 'moderation', reply))) return;
      const { spaceId, code } = request.params;
      const { spaces } = getDbs();
      const oid = ObjectId.isValid(spaceId) ? new ObjectId(spaceId) : null;
      await spaces.collection('invites').updateOne(
        { code, spaceId: oid ? { $in: [spaceId, oid] } : spaceId },
        { $set: { revokedAt: new Date() } }
      );
      await recordAuditLog(request, 'space.invite.revoke', 'space', spaceId, { code });
      return reply.send({ ok: true });
    }
  );

  app.patch<{ Params: { spaceId: string } }>('/admin/spaces/:spaceId/transfer-owner', async (request, reply) => {
    if (!(await requireCap(request.admin!.userId, 'destructive', reply))) return;
    const { newOwnerId } = z.object({ newOwnerId: z.string().min(1) }).parse(request.body ?? {});
    const { spaceId } = request.params;
    if (!ObjectId.isValid(spaceId)) {
      return reply.status(400).send({ error: { code: 'invalid_id', message: 'Invalid spaceId' } });
    }
    const { spaces, core } = getDbs();
    const targetUser = await core.collection('profiles').findOne({ userId: newOwnerId });
    if (!targetUser) {
      return reply.status(404).send({ error: { code: 'not_found', message: 'Target owner user not found' } });
    }
    const space = await spaces.collection('spaces').findOne({ _id: new ObjectId(spaceId) });
    if (!space) {
      return reply.status(404).send({ error: { code: 'not_found', message: 'Space not found' } });
    }
    await spaces.collection('spaces').updateOne(
      { _id: new ObjectId(spaceId) },
      { $set: { ownerId: newOwnerId, updatedAt: new Date() } }
    );
    await recordAuditLog(request, 'space.transfer_owner', 'space', spaceId, {
      previousOwnerId: space.ownerId,
      newOwnerId,
    });
    return reply.send({ ok: true, ownerId: newOwnerId });
  });

  // 4. ACQUISITION & RETENTION FUNNEL
  app.get<{ Querystring: { days?: string } }>('/admin/acquisition', async (request, reply) => {
    const days = Math.min(365, Math.max(1, Number(request.query?.days || 30)));
    const since = new Date(Date.now() - days * 86400 * 1000);
    const { core, spaces, auth } = getDbs();

    const [byPlatform, bySpace, byReferrer, dailySignups, topInvites, totalUsers, recentSignups] =
      await Promise.all([
        core
          .collection('profiles')
          .aggregate([
            { $match: { createdAt: { $gte: since } } },
            { $group: { _id: { $ifNull: ['$signupPlatform', 'unknown'] }, count: { $sum: 1 } } },
            { $sort: { count: -1 } },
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
            { $limit: 15 },
          ])
          .toArray()
          .catch(() => []),
        core
          .collection('profiles')
          .aggregate([
            { $match: { signupReferrer: { $type: 'string', $ne: '' } } },
            { $group: { _id: '$signupReferrer', count: { $sum: 1 } } },
            { $sort: { count: -1 } },
            { $limit: 10 },
          ])
          .toArray()
          .catch(() => []),
        core
          .collection('profiles')
          .aggregate([
            { $match: { createdAt: { $gte: since } } },
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
                total: { $sum: 1 },
                spaceInvite: {
                  $sum: { $cond: [{ $ifNull: ['$signupSpaceId', false] }, 1, 0] },
                },
              },
            },
            { $sort: { _id: 1 } },
          ])
          .toArray()
          .catch(() => []),
        spaces
          .collection('invites')
          .find({ uses: { $gt: 0 } })
          .sort({ uses: -1 })
          .limit(12)
          .toArray()
          .catch(() => []),
        core.collection('profiles').countDocuments({}),
        core
          .collection('profiles')
          .find({ createdAt: { $gte: new Date(Date.now() - 45 * 86400 * 1000) } }, { projection: { userId: 1, createdAt: 1 } })
          .limit(1000)
          .toArray()
          .catch(() => []),
      ]);

    // Resolve space names for bySpace + topInvites
    const lookupIds = new Set<string>();
    for (const s of bySpace) if (s._id && ObjectId.isValid(String(s._id))) lookupIds.add(String(s._id));
    for (const i of topInvites) if (i.spaceId && ObjectId.isValid(String(i.spaceId))) lookupIds.add(String(i.spaceId));
    const sDocs =
      lookupIds.size > 0
        ? await spaces
            .collection('spaces')
            .find({ _id: { $in: Array.from(lookupIds).map((id) => new ObjectId(id)) } }, { projection: { name: 1 } })
            .toArray()
            .catch(() => [])
        : [];
    const sMap = new Map(sDocs.map((d) => [d._id.toString(), String(d.name)]));

    // Compute D1 / D7 / D30 retention from sessions.lastUsedAt
    const nowMs = Date.now();
    const retention = { d1: { eligible: 0, retained: 0 }, d7: { eligible: 0, retained: 0 }, d30: { eligible: 0, retained: 0 } };
    if (recentSignups.length > 0) {
      const uids = recentSignups.map((u) => u.userId).filter(Boolean);
      const sessAgg = await auth
        .collection('sessions')
        .aggregate([
          { $match: { userId: { $in: uids } } },
          {
            $group: {
              _id: '$userId',
              lastActive: {
                $max: { $ifNull: ['$lastActiveAt', { $ifNull: ['$lastUsedAt', '$updatedAt'] }] },
              },
            },
          },
        ])
        .toArray()
        .catch(() => []);
      const lastMap = new Map(sessAgg.map((x) => [String(x._id), x.lastActive ? new Date(x.lastActive).getTime() : 0]));

      for (const u of recentSignups) {
        const createdMs = u.createdAt ? new Date(u.createdAt).getTime() : 0;
        if (!createdMs) continue;
        const ageDays = (nowMs - createdMs) / 86400_000;
        const activeMs = lastMap.get(u.userId) || 0;
        const diffDays = activeMs ? (activeMs - createdMs) / 86400_000 : -1;
        if (ageDays >= 1) {
          retention.d1.eligible += 1;
          if (diffDays >= 1) retention.d1.retained += 1;
        }
        if (ageDays >= 7) {
          retention.d7.eligible += 1;
          if (diffDays >= 7) retention.d7.retained += 1;
        }
        if (ageDays >= 30) {
          retention.d30.eligible += 1;
          if (diffDays >= 30) retention.d30.retained += 1;
        }
      }
    }

    const pct = (r: { eligible: number; retained: number }) =>
      r.eligible > 0 ? Math.round((r.retained / r.eligible) * 100) : 0;

    return reply.send({
      days,
      totalUsers,
      signupsInRange: dailySignups.reduce((acc, d) => acc + Number(d.total || 0), 0),
      spaceInviteSignupsInRange: dailySignups.reduce((acc, d) => acc + Number(d.spaceInvite || 0), 0),
      byPlatform: byPlatform.map((p) => ({ platform: String(p._id || 'unknown'), count: Number(p.count || 0) })),
      bySpace: bySpace.map((s) => ({
        spaceId: String(s._id),
        spaceName: s.spaceName || sMap.get(String(s._id)) || String(s._id),
        count: Number(s.count || 0),
      })),
      byReferrer: byReferrer.map((r) => ({ referrer: String(r._id), count: Number(r.count || 0) })),
      dailySeries: dailySignups.map((d) => ({
        date: d._id,
        label: String(d._id).slice(5),
        total: Number(d.total || 0),
        spaceInvite: Number(d.spaceInvite || 0),
      })),
      topInvites: topInvites.map((inv) => ({
        code: inv.code,
        spaceId: String(inv.spaceId),
        spaceName: sMap.get(String(inv.spaceId)) || String(inv.spaceId),
        uses: inv.uses ?? 0,
        revoked: Boolean(inv.revokedAt),
      })),
      retention: {
        d1Pct: pct(retention.d1),
        d1Eligible: retention.d1.eligible,
        d7Pct: pct(retention.d7),
        d7Eligible: retention.d7.eligible,
        d30Pct: pct(retention.d30),
        d30Eligible: retention.d30.eligible,
      },
    });
  });

  // 5. REPORTS & TRUST/SAFETY QUEUE + BANNED HASHTAGS
  app.get<{ Querystring: { status?: string; limit?: string } }>('/admin/reports', async (request, reply) => {
    const status = (request.query?.status || 'all').toLowerCase();
    const limit = Math.min(200, Math.max(1, Number(request.query?.limit || 60)));
    const { core } = getDbs();
    const filter: Record<string, unknown> = {};
    if (status && status !== 'all') filter.status = status;

    const [docs, countsAgg, bannedTags] = await Promise.all([
      core.collection('reports').find(filter).sort({ createdAt: -1 }).limit(limit).toArray().catch(() => []),
      core
        .collection('reports')
        .aggregate([{ $group: { _id: { $ifNull: ['$status', 'open'] }, count: { $sum: 1 } } }])
        .toArray()
        .catch(() => []),
      core.collection('banned_hashtags').find({}).sort({ createdAt: -1 }).limit(100).toArray().catch(() => []),
    ]);

    const userIds = new Set<string>();
    for (const r of docs) {
      if (r.reporterId) userIds.add(String(r.reporterId));
      if (r.targetOwnerId) userIds.add(String(r.targetOwnerId));
      if (r.targetType === 'user' && r.targetId) userIds.add(String(r.targetId));
    }
    const profiles =
      userIds.size > 0
        ? await core
            .collection('profiles')
            .find({ userId: { $in: Array.from(userIds) } }, { projection: { userId: 1, username: 1, name: 1, avatarKey: 1 } })
            .toArray()
            .catch(() => [])
        : [];
    const pMap = new Map(profiles.map((p) => [p.userId, p]));
    const fmtUser = (uid?: string) => {
      if (!uid) return null;
      const p = pMap.get(String(uid));
      return p ? { userId: p.userId, username: p.username, name: p.name ?? null, avatarUrl: resolveMediaUrl(p.avatarKey) } : { userId: String(uid), username: String(uid).slice(0, 8), name: null, avatarUrl: null };
    };

    const statusCounts: Record<string, number> = { open: 0, reviewing: 0, resolved: 0, dismissed: 0 };
    for (const c of countsAgg) statusCounts[String(c._id)] = Number(c.count || 0);

    return reply.send({
      reports: docs.map((r) => ({
        id: r._id.toString(),
        targetType: r.targetType || 'unknown',
        targetId: String(r.targetId || ''),
        reason: r.reason || 'other',
        details: r.details || r.description || null,
        status: r.status || 'open',
        moderatorNote: r.moderatorNote ?? null,
        reviewedBy: r.reviewedBy ?? null,
        reporter: fmtUser(r.reporterId),
        targetOwner: fmtUser(r.targetOwnerId || (r.targetType === 'user' ? r.targetId : undefined)),
        createdAt: toIso(r.createdAt),
        updatedAt: toIso(r.updatedAt),
      })),
      counts: statusCounts,
      bannedHashtags: bannedTags.map((h) => ({
        tag: h.tag || h.hashtag || h._id?.toString(),
        reason: h.reason ?? null,
        createdAt: toIso(h.createdAt),
      })),
    });
  });

  app.patch<{ Params: { id: string } }>('/admin/reports/:id', async (request, reply) => {
    if (!(await requireCap(request.admin!.userId, 'moderation', reply))) return;
    const { id } = request.params;
    if (!ObjectId.isValid(id)) {
      return reply.status(400).send({ error: { code: 'invalid_id', message: 'Invalid report ID' } });
    }
    const body = z
      .object({
        status: z.enum(['open', 'reviewing', 'resolved', 'dismissed']),
        moderatorNote: z.string().max(1000).optional(),
        action: z.enum(['none', 'ban_user', 'delete_target']).optional(),
      })
      .parse(request.body ?? {});

    const { core } = getDbs();
    const report = await core.collection('reports').findOne({ _id: new ObjectId(id) });
    if (!report) {
      return reply.status(404).send({ error: { code: 'not_found', message: 'Report not found' } });
    }

    if (body.action === 'ban_user') {
      const targetUser = report.targetOwnerId || (report.targetType === 'user' ? report.targetId : null);
      if (targetUser) {
        await core.collection('profiles').updateOne(
          { userId: String(targetUser) },
          { $set: { isBanned: true, banReason: body.moderatorNote || `Report ${id}: ${report.reason || 'violation'}`, updatedAt: new Date() } }
        );
      }
    } else if (body.action === 'delete_target' && report.targetId) {
      const collMap: Record<string, string> = { post: 'posts', reel: 'reels', story: 'stories', comment: 'comments' };
      const coll = collMap[String(report.targetType)];
      if (coll && ObjectId.isValid(String(report.targetId))) {
        await core.collection(coll).updateOne(
          { _id: new ObjectId(String(report.targetId)) },
          { $set: { deleted: true, deletedAt: new Date(), deletedBy: request.admin!.userId } }
        );
      }
    }

    await core.collection('reports').updateOne(
      { _id: new ObjectId(id) },
      {
        $set: {
          status: body.status,
          moderatorNote: body.moderatorNote ?? report.moderatorNote ?? null,
          reviewedBy: request.admin!.username,
          updatedAt: new Date(),
        },
      }
    );
    await recordAuditLog(request, `report.${body.status}`, 'report', id, {
      action: body.action || 'none',
      note: body.moderatorNote || null,
    });
    return reply.send({ ok: true });
  });

  app.post('/admin/banned-hashtags', async (request, reply) => {
    if (!(await requireCap(request.admin!.userId, 'moderation', reply))) return;
    const { tag, reason } = z
      .object({ tag: z.string().trim().min(1).max(64), reason: z.string().max(200).optional() })
      .parse(request.body ?? {});
    const clean = tag.toLowerCase().replace(/^#/, '').replace(/[^a-z0-9_]/g, '');
    if (!clean) return reply.status(400).send({ error: { code: 'invalid_tag', message: 'Invalid hashtag' } });
    const { core } = getDbs();
    await core.collection('banned_hashtags').updateOne(
      { tag: clean },
      { $set: { tag: clean, reason: reason || null, addedBy: request.admin!.username, createdAt: new Date() } },
      { upsert: true }
    );
    await recordAuditLog(request, 'hashtag.ban', 'hashtag', clean, { reason: reason || null });
    return reply.status(201).send({ ok: true, tag: clean });
  });

  app.delete<{ Params: { tag: string } }>('/admin/banned-hashtags/:tag', async (request, reply) => {
    if (!(await requireCap(request.admin!.userId, 'moderation', reply))) return;
    const clean = request.params.tag.toLowerCase().replace(/^#/, '');
    const { core } = getDbs();
    await core.collection('banned_hashtags').deleteOne({ $or: [{ tag: clean }, { hashtag: clean }] });
    await recordAuditLog(request, 'hashtag.unban', 'hashtag', clean, {});
    return reply.send({ ok: true });
  });

  // 6. BULK ACTIONS
  app.post('/admin/bulk', async (request, reply) => {
    const body = z
      .object({
        resource: z.enum(['users', 'spaces', 'bots']),
        action: z.enum(['verify', 'unverify', 'ban', 'unban', 'disable', 'enable', 'delete']),
        ids: z.array(z.string().min(1)).min(1).max(100),
      })
      .parse(request.body ?? {});

    const cap = body.action === 'delete' ? 'destructive' : 'moderation';
    if (!(await requireCap(request.admin!.userId, cap, reply))) return;

    const { core, spaces, bots } = getDbs();
    let affected = 0;

    if (body.resource === 'users') {
      const patch =
        body.action === 'verify'
          ? { verified: true }
          : body.action === 'unverify'
            ? { verified: false }
            : body.action === 'ban'
              ? { isBanned: true, banReason: 'Bulk admin action' }
              : body.action === 'unban'
                ? { isBanned: false, banReason: null }
                : null;
      if (patch) {
        const res = await core.collection('profiles').updateMany({ userId: { $in: body.ids } }, { $set: { ...patch, updatedAt: new Date() } });
        affected = res.modifiedCount;
      }
    } else if (body.resource === 'spaces') {
      const oids = body.ids.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
      if (oids.length > 0) {
        if (body.action === 'delete') {
          const res = await spaces.collection('spaces').deleteMany({ _id: { $in: oids } });
          affected = res.deletedCount;
        } else {
          const patch = body.action === 'verify' ? { verified: true } : body.action === 'unverify' ? { verified: false } : null;
          if (patch) {
            const res = await spaces.collection('spaces').updateMany({ _id: { $in: oids } }, { $set: { ...patch, updatedAt: new Date() } });
            affected = res.modifiedCount;
          }
        }
      }
    } else if (body.resource === 'bots') {
      const oids = body.ids.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
      if (oids.length > 0) {
        const patch =
          body.action === 'verify'
            ? { isVerified: true }
            : body.action === 'unverify'
              ? { isVerified: false }
              : body.action === 'disable'
                ? { disabled: true }
                : body.action === 'enable'
                  ? { disabled: false }
                  : null;
        if (patch) {
          const res = await bots.collection('bots').updateMany({ _id: { $in: oids } }, { $set: { ...patch, updatedAt: new Date() } });
          affected = res.modifiedCount;
        }
      }
    }

    await recordAuditLog(request, `bulk.${body.resource}.${body.action}`, body.resource, `${body.ids.length} items`, {
      ids: body.ids.slice(0, 20),
      affected,
    });
    return reply.send({ ok: true, affected });
  });

  // 7. LIVE VOICE MODERATION
  app.post('/admin/voice/moderate', async (request, reply) => {
    if (!(await requireCap(request.admin!.userId, 'voice', reply))) return;
    const body = z
      .object({
        spaceId: z.string().min(1),
        channelId: z.string().min(1),
        userId: z.string().min(1),
        serverMuted: z.boolean().optional(),
        serverDeafened: z.boolean().optional(),
      })
      .parse(request.body ?? {});

    const res = await fetch(
      `${config.voiceUrl}/internal/spaces/${encodeURIComponent(body.spaceId)}/channels/${encodeURIComponent(body.channelId)}/participants/${encodeURIComponent(body.userId)}/moderate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-token': config.internalToken },
        body: JSON.stringify({ serverMuted: body.serverMuted, serverDeafened: body.serverDeafened }),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return reply.status(res.status).send({ error: { code: 'voice_error', message: txt || 'Voice moderation failed' } });
    }
    await recordAuditLog(request, 'voice.moderate', 'user', body.userId, body);
    return reply.send({ ok: true });
  });

  app.post('/admin/voice/kick', async (request, reply) => {
    if (!(await requireCap(request.admin!.userId, 'voice', reply))) return;
    const body = z
      .object({
        spaceId: z.string().min(1),
        channelId: z.string().min(1),
        userId: z.string().min(1),
      })
      .parse(request.body ?? {});

    const res = await fetch(
      `${config.voiceUrl}/internal/spaces/${encodeURIComponent(body.spaceId)}/channels/${encodeURIComponent(body.channelId)}/leave`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-token': config.internalToken },
        body: JSON.stringify({ userId: body.userId }),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok && res.status !== 204) {
      const txt = await res.text().catch(() => '');
      return reply.status(res.status).send({ error: { code: 'voice_error', message: txt || 'Kick failed' } });
    }
    await recordAuditLog(request, 'voice.kick', 'user', body.userId, body);
    return reply.send({ ok: true });
  });

  // 8. BROADCAST ANNOUNCEMENTS & BANNERS
  app.get('/admin/announcements', async (_request, reply) => {
    const { core } = getDbs();
    const docs = await core.collection('admin_announcements').find({}).sort({ createdAt: -1 }).limit(50).toArray();
    return reply.send({
      announcements: docs.map((d) => ({
        id: d._id.toString(),
        title: d.title,
        message: d.message,
        severity: d.severity || 'info',
        audience: d.audience || 'all',
        dismissible: Boolean(d.dismissible),
        active: Boolean(d.active),
        ctaLabel: d.ctaLabel ?? null,
        ctaUrl: d.ctaUrl ?? null,
        createdBy: d.createdBy ?? null,
        createdAt: toIso(d.createdAt),
        expiresAt: toIso(d.expiresAt),
      })),
    });
  });

  app.post('/admin/announcements', async (request, reply) => {
    if (!(await requireCap(request.admin!.userId, 'announce', reply))) return;
    const body = z
      .object({
        title: z.string().trim().min(1).max(120),
        message: z.string().trim().min(1).max(600),
        severity: z.enum(['info', 'warning', 'critical', 'release']).default('info'),
        audience: z.enum(['all', 'web', 'desktop', 'mobile', 'admins']).default('all'),
        dismissible: z.boolean().default(true),
        ctaLabel: z.string().trim().max(40).optional(),
        ctaUrl: z.string().trim().max(400).optional(),
        expiresAt: z.string().nullable().optional(),
      })
      .parse(request.body ?? {});

    const { core } = getDbs();
    const doc = {
      ...body,
      ctaLabel: body.ctaLabel || null,
      ctaUrl: body.ctaUrl || null,
      expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
      active: true,
      createdBy: request.admin!.username,
      createdAt: new Date(),
    };
    const ins = await core.collection('admin_announcements').insertOne(doc);
    await syncActiveAnnouncementsCache();
    await recordAuditLog(request, 'announcement.create', 'announcement', ins.insertedId.toString(), { title: doc.title, audience: doc.audience });
    return reply.status(201).send({ ok: true, id: ins.insertedId.toString() });
  });

  app.patch<{ Params: { id: string } }>('/admin/announcements/:id', async (request, reply) => {
    if (!(await requireCap(request.admin!.userId, 'announce', reply))) return;
    const { id } = request.params;
    if (!ObjectId.isValid(id)) return reply.status(400).send({ error: { code: 'invalid_id', message: 'Invalid ID' } });
    const { active } = z.object({ active: z.boolean() }).parse(request.body ?? {});
    const { core } = getDbs();
    await core.collection('admin_announcements').updateOne({ _id: new ObjectId(id) }, { $set: { active, updatedAt: new Date() } });
    await syncActiveAnnouncementsCache();
    await recordAuditLog(request, 'announcement.toggle', 'announcement', id, { active });
    return reply.send({ ok: true });
  });

  app.delete<{ Params: { id: string } }>('/admin/announcements/:id', async (request, reply) => {
    if (!(await requireCap(request.admin!.userId, 'announce', reply))) return;
    const { id } = request.params;
    if (!ObjectId.isValid(id)) return reply.status(400).send({ error: { code: 'invalid_id', message: 'Invalid ID' } });
    const { core } = getDbs();
    await core.collection('admin_announcements').deleteOne({ _id: new ObjectId(id) });
    await syncActiveAnnouncementsCache();
    await recordAuditLog(request, 'announcement.delete', 'announcement', id, {});
    return reply.send({ ok: true });
  });

  // 9. BOT ABUSE MONITOR & TOKEN REVOKE
  app.get('/admin/bots/abuse', async (_request, reply) => {
    const { bots, core } = getDbs();
    const since24h = new Date(Date.now() - 86400 * 1000);
    const [botDocs, installAgg, auditAgg] = await Promise.all([
      bots.collection('bots').find({}).sort({ createdAt: -1 }).limit(100).toArray().catch(() => []),
      bots
        .collection('bot_installs')
        .aggregate([{ $group: { _id: '$botId', installs: { $sum: 1 } } }])
        .toArray()
        .catch(() => []),
      bots
        .collection('bot_audit_logs')
        .aggregate([
          { $match: { createdAt: { $gte: since24h } } },
          {
            $group: {
              _id: '$botId',
              actions24h: { $sum: 1 },
              errors24h: { $sum: { $cond: [{ $eq: ['$status', 'error'] }, 1, 0] } },
              lastActionAt: { $max: '$createdAt' },
            },
          },
        ])
        .toArray()
        .catch(() => []),
    ]);
    const ownerIds = Array.from(new Set(botDocs.map((b) => String(b.ownerId || '')).filter(Boolean)));
    const owners = ownerIds.length
      ? await core.collection('profiles').find({ userId: { $in: ownerIds } }, { projection: { userId: 1, username: 1 } }).toArray().catch(() => [])
      : [];
    const ownerMap = new Map(owners.map((o) => [o.userId, o.username]));
    const instMap = new Map(installAgg.map((i) => [String(i._id), Number(i.installs || 0)]));
    const audMap = new Map(auditAgg.map((a) => [String(a._id), a]));

    return reply.send({
      bots: botDocs.map((b) => {
        const id = b._id.toString();
        const a = audMap.get(id);
        return {
          botId: id,
          name: b.name,
          avatarUrl: resolveMediaUrl(b.avatarUrl),
          ownerId: b.ownerId ?? null,
          ownerUsername: b.ownerId ? ownerMap.get(String(b.ownerId)) ?? null : null,
          verified: Boolean(b.isVerified),
          disabled: Boolean(b.disabled),
          installs: instMap.get(id) ?? 0,
          actions24h: Number(a?.actions24h || 0),
          errors24h: Number(a?.errors24h || 0),
          lastActionAt: toIso(a?.lastActionAt),
          totalMessages: b.stats?.messageCount ?? 0,
          totalApiCalls: b.stats?.apiCalls ?? 0,
          createdAt: toIso(b.createdAt),
        };
      }),
    });
  });

  app.post<{ Params: { botId: string } }>('/admin/bots/:botId/revoke-token', async (request, reply) => {
    if (!(await requireCap(request.admin!.userId, 'bots', reply))) return;
    const { botId } = request.params;
    if (!ObjectId.isValid(botId)) return reply.status(400).send({ error: { code: 'invalid_id', message: 'Invalid botId' } });
    const { bots } = getDbs();
    const invalidated = `revoked_${crypto.randomBytes(16).toString('hex')}`;
    await bots.collection('bots').updateOne(
      { _id: new ObjectId(botId) },
      { $set: { tokenHash: invalidated, tokenRevokedAt: new Date(), updatedAt: new Date() } }
    );
    await recordAuditLog(request, 'bot.revoke_token', 'bot', botId, {});
    return reply.send({ ok: true });
  });

  // 10. OBSERVABILITY (Mongo stats, Redis, Admin-API runtime, live service latencies)
  app.get('/admin/observability', async (_request, reply) => {
    const { core, spaces, auth, bots, redis } = getDbs();
    const mem = process.memoryUsage();
    const dbStatsEntries = await Promise.all(
      [
        ['core', core],
        ['spaces', spaces],
        ['auth', auth],
        ['bots', bots],
      ].map(async ([name, db]: any) => {
        try {
          const st = await db.stats();
          return {
            name,
            collections: st.collections ?? 0,
            objects: st.objects ?? 0,
            dataSizeMb: Number(((st.dataSize || 0) / (1024 * 1024)).toFixed(2)),
            storageSizeMb: Number(((st.storageSize || 0) / (1024 * 1024)).toFixed(2)),
          };
        } catch {
          return { name, collections: 0, objects: 0, dataSizeMb: 0, storageSizeMb: 0 };
        }
      })
    );

    const services = [
      ['auth', `${config.authUrl}/health`],
      ['core', `${config.coreUrl}/health`],
      ['chat', `${config.chatUrl}/health`],
      ['voice', `${config.voiceUrl}/health`],
      ['spaces', `${config.spacesUrl}/health`],
      ['recommendation', `${config.recommendationUrl}/health`],
      ['notifications', `${config.notificationsUrl}/health`],
      ['bot-gateway', `${config.botGatewayUrl}/health`],
    ];
    const latencies = await Promise.all(
      services.map(async ([name, url]) => {
        const t0 = Date.now();
        try {
          const r = await fetch(url, { signal: AbortSignal.timeout(2500) });
          return { name, status: r.ok ? 'healthy' : 'degraded', httpCode: r.status, latencyMs: Date.now() - t0 };
        } catch {
          return { name, status: 'down', httpCode: 0, latencyMs: Date.now() - t0 };
        }
      })
    );

    let redisMetrics: Record<string, string> = {};
    try {
      const info = await redis.info('memory');
      const statsInfo = await redis.info('stats');
      const clientsInfo = await redis.info('clients');
      const pick = (src: string, key: string) => {
        const m = src.match(new RegExp(`^${key}:(.+)$`, 'm'));
        return m ? m[1].trim() : '';
      };
      redisMetrics = {
        usedMemory: pick(info, 'used_memory_human'),
        peakMemory: pick(info, 'used_memory_peak_human'),
        connectedClients: pick(clientsInfo, 'connected_clients'),
        opsPerSec: pick(statsInfo, 'instantaneous_ops_per_sec'),
      };
    } catch {
      redisMetrics = {};
    }

    const recentBotErrors = await bots
      .collection('bot_audit_logs')
      .find({ status: 'error' })
      .sort({ createdAt: -1 })
      .limit(15)
      .toArray()
      .catch(() => []);

    return reply.send({
      runtime: {
        uptimeSec: Math.round(process.uptime()),
        rssMb: Math.round(mem.rss / (1024 * 1024)),
        heapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
        nodeVersion: process.version,
      },
      databases: dbStatsEntries,
      redis: redisMetrics,
      latencies,
      recentErrors: recentBotErrors.map((e) => ({
        id: e._id.toString(),
        source: `bot:${e.botId}`,
        action: e.actionType || 'error',
        message: e.error || JSON.stringify(e.metadata || {}),
        createdAt: toIso(e.createdAt),
      })),
      checkedAt: new Date().toISOString(),
    });
  });

  // 11. GRANULAR ADMIN RBAC
  app.get('/admin/rbac', async (_request, reply) => {
    const { core } = getDbs();
    const [admins, roleDocs] = await Promise.all([
      core.collection('profiles').find({ isAdmin: true }).project({ userId: 1, username: 1, name: 1, avatarKey: 1 }).toArray(),
      core.collection('admin_roles').find({}).toArray().catch(() => []),
    ]);
    const roleMap = new Map(roleDocs.map((r) => [String(r.userId), r.role]));
    return reply.send({
      admins: admins.map((a) => ({
        userId: a.userId,
        username: a.username,
        name: a.name ?? null,
        avatarUrl: resolveMediaUrl(a.avatarKey),
        role: (roleMap.get(a.userId) || 'super_admin') as AdminRole,
        isEnvOwner: config.adminUserIds.has(a.userId),
      })),
      roles: [
        { id: 'super_admin', label: 'Super Admin', description: 'Full access including RBAC, config, and destructive actions' },
        { id: 'moderator', label: 'Moderator', description: 'Reports, bans, content deletion, voice & bot moderation' },
        { id: 'support', label: 'Support', description: 'User inspector, notes, and read access' },
        { id: 'analyst', label: 'Analyst', description: 'Read-only dashboards, analytics, and exports' },
      ],
    });
  });

  app.put<{ Params: { userId: string } }>('/admin/rbac/:userId', async (request, reply) => {
    if (!(await requireCap(request.admin!.userId, 'rbac', reply))) return;
    const { userId } = request.params;
    const { role } = z.object({ role: z.enum(['super_admin', 'moderator', 'support', 'analyst']) }).parse(request.body ?? {});
    const { core } = getDbs();
    await core.collection('admin_roles').updateOne(
      { userId },
      { $set: { userId, role, updatedBy: request.admin!.username, updatedAt: new Date() } },
      { upsert: true }
    );
    await recordAuditLog(request, 'rbac.role_update', 'user', userId, { role });
    return reply.send({ ok: true, userId, role });
  });

  // 12. FILTERABLE AUDIT LOGS
  app.get<{ Querystring: { q?: string; action?: string; actor?: string; targetType?: string; limit?: string } }>(
    '/admin/audit-logs/search',
    async (request, reply) => {
      const { core } = getDbs();
      const limit = Math.min(300, Math.max(1, Number(request.query?.limit || 120)));
      const filter: Record<string, unknown> = {};
      if (request.query?.action) filter.action = new RegExp(escapeRegex(request.query.action), 'i');
      if (request.query?.actor) filter.actorUsername = new RegExp(escapeRegex(request.query.actor), 'i');
      if (request.query?.targetType && request.query.targetType !== 'all') filter.targetType = request.query.targetType;
      if (request.query?.q) {
        const re = new RegExp(escapeRegex(request.query.q), 'i');
        filter.$or = [{ action: re }, { actorUsername: re }, { targetId: re }, { targetType: re }];
      }
      const docs = await core.collection('admin_audit_logs').find(filter).sort({ createdAt: -1 }).limit(limit).toArray();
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
    }
  );

  // 13. CHAT ACTIVITY, DEVICE/OS SHARE % & USER LAST ACTIVE INSIGHTS
  type PlatformCategoryId = 'desktop_app' | 'desktop_web' | 'mobile_app' | 'mobile_web' | 'api_other';
  const CATEGORY_LABELS: Record<PlatformCategoryId, string> = {
    desktop_app: 'Desktop App',
    desktop_web: 'Desktop Web',
    mobile_app: 'Mobile App',
    mobile_web: 'Mobile Web',
    api_other: 'API / Other',
  };

  function classifyUserAgent(rawUa?: string | null): {
    category: PlatformCategoryId;
    categoryLabel: string;
    os: string;
    browser: string;
    appVersion: string | null;
  } {
    const ua = String(rawUa || '').trim();
    const low = ua.toLowerCase();

    // Parse Nebron desktop app version if present (e.g. nebron-desktop-linux/1.2.0)
    const verMatch = ua.match(/nebron-desktop-(?:linux|windows|win|macos|mac|darwin)\/([0-9]+\.[0-9]+\.[0-9]+)/i)
      || ua.match(/nebron(?:native)?\/([0-9]+\.[0-9]+(?:\.[0-9]+)?)/i);
    const appVersion = verMatch ? verMatch[1] : null;

    // 1. Desktop Native / Electron / Tauri App
    if (
      low.includes('nebron-desktop') ||
      low.includes('electron/') ||
      low.includes('nebronnative') ||
      low.includes('tauri')
    ) {
      let os = 'Other';
      if (low.includes('nebronnative')) os = 'Native Rust';
      else if (low.includes('nebron-desktop-linux') || low.includes('linux') || low.includes('x11')) os = 'Linux';
      else if (low.includes('nebron-desktop-win') || low.includes('windows') || low.includes('win64')) os = 'Windows';
      else if (low.includes('nebron-desktop-mac') || low.includes('macintosh') || low.includes('darwin') || low.includes('mac os')) os = 'macOS';
      return {
        category: 'desktop_app',
        categoryLabel: CATEGORY_LABELS.desktop_app,
        os,
        browser: low.includes('nebronnative') ? 'Native (eframe)' : low.includes('tauri') ? 'Tauri' : 'Electron',
        appVersion,
      };
    }

    // 2. Mobile Native App (Android OkHttp / iOS CFNetwork / Expo / React Native)
    if (
      low.includes('okhttp') ||
      low.includes('cfnetwork') ||
      low.includes('expo') ||
      low.includes('reactnative') ||
      low.includes('nebron-mobile') ||
      low.includes('nebronandroid') ||
      low.includes('nebronios')
    ) {
      const os = low.includes('cfnetwork') || low.includes('ios') || low.includes('darwin') || low.includes('nebronios')
        ? 'iOS'
        : 'Android';
      return {
        category: 'mobile_app',
        categoryLabel: CATEGORY_LABELS.mobile_app,
        os,
        browser: low.includes('okhttp') ? 'OkHttp (App)' : low.includes('cfnetwork') ? 'CFNetwork (App)' : 'Mobile App',
        appVersion,
      };
    }

    // 3. Server / Bot / API clients
    if (!ua || low === 'node' || low.startsWith('node/') || low.includes('undici') || low.includes('curl/') || low.includes('python-requests') || low.includes('axios/')) {
      return {
        category: 'api_other',
        categoryLabel: CATEGORY_LABELS.api_other,
        os: 'Server',
        browser: low.includes('node') || low.includes('undici') ? 'Node.js' : low.includes('curl') ? 'cURL' : low.includes('axios') ? 'Axios' : 'API',
        appVersion: null,
      };
    }

    // 4. Browser detection
    let browser = 'Other Browser';
    if (low.includes('opr/') || low.includes('opera')) browser = 'Opera';
    else if (low.includes('edg/') || low.includes('edga/') || low.includes('edgios/')) browser = 'Edge';
    else if (low.includes('crios/') || low.includes('chrome/')) browser = 'Chrome';
    else if (low.includes('fxios/') || low.includes('firefox/')) browser = 'Firefox';
    else if (low.includes('version/60.5') && low.includes('linux')) browser = 'WebKitGTK';
    else if (low.includes('safari/')) browser = 'Safari';

    // 5. Mobile Web
    if (
      low.includes('iphone') ||
      low.includes('ipad') ||
      low.includes('ipod') ||
      (low.includes('android') && low.includes('mobile'))
    ) {
      const os = low.includes('iphone') || low.includes('ipad') || low.includes('ipod') ? 'iOS' : 'Android';
      return {
        category: 'mobile_web',
        categoryLabel: CATEGORY_LABELS.mobile_web,
        os,
        browser,
        appVersion: null,
      };
    }

    // 6. Desktop Web
    let os = 'Other';
    if (low.includes('windows') || low.includes('win64') || low.includes('wow64')) os = 'Windows';
    else if (low.includes('linux') || low.includes('x11')) os = 'Linux';
    else if (low.includes('macintosh') || low.includes('mac os x')) os = 'macOS';
    else if (low.includes('cros')) os = 'ChromeOS';

    return {
      category: 'desktop_web',
      categoryLabel: CATEGORY_LABELS.desktop_web,
      os,
      browser,
      appVersion: null,
    };
  }

  function buildShareBucket(
    entries: Array<{ category: PlatformCategoryId; os: string }>,
    denominatorOverride?: number
  ) {
    const total = denominatorOverride && denominatorOverride > 0 ? denominatorOverride : entries.length;
    const catMap = new Map<PlatformCategoryId, { count: number; osMap: Map<string, number> }>();
    for (const e of entries) {
      let bucket = catMap.get(e.category);
      if (!bucket) {
        bucket = { count: 0, osMap: new Map() };
        catMap.set(e.category, bucket);
      }
      bucket.count += 1;
      bucket.osMap.set(e.os, (bucket.osMap.get(e.os) || 0) + 1);
    }

    const categories = Array.from(catMap.entries())
      .map(([id, b]) => ({
        id,
        label: CATEGORY_LABELS[id],
        count: b.count,
        pct: total > 0 ? Number(((b.count / total) * 100).toFixed(1)) : 0,
        children: Array.from(b.osMap.entries())
          .map(([os, c]) => ({
            os,
            count: c,
            pctOfTotal: total > 0 ? Number(((c / total) * 100).toFixed(1)) : 0,
            pctOfCategory: b.count > 0 ? Number(((c / b.count) * 100).toFixed(1)) : 0,
          }))
          .sort((a, b2) => b2.count - a.count),
      }))
      .sort((a, b) => b.count - a.count);

    return { total, categories };
  }

  app.get<{ Querystring: { days?: string } }>('/admin/insights', async (request, reply) => {
    const days = Math.min(90, Math.max(7, Number(request.query?.days || 30)));
    const { core, auth, redis } = getDbs();

    const dateKeys: string[] = [];
    const now = new Date();
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 86400_000);
      dateKeys.push(d.toISOString().slice(0, 10));
    }
    const sinceDate = new Date(now.getTime() - days * 86400_000);

    const [pdsDocs, profiles, sessions, redisMsgVals] = await Promise.all([
      core
        .collection('platform_daily_stats')
        .find({ date: { $gte: dateKeys[0] } })
        .sort({ date: 1 })
        .toArray()
        .catch(() => []),
      core
        .collection('profiles')
        .find({}, { projection: { userId: 1, username: 1, name: 1, avatarKey: 1, verified: 1, isBanned: 1, createdAt: 1 } })
        .toArray()
        .catch(() => []),
      auth
        .collection('sessions')
        .find(
          {},
          { projection: { userId: 1, userAgent: 1, createdAt: 1, lastActiveAt: 1, lastUsedAt: 1, updatedAt: 1 } }
        )
        .toArray()
        .catch(() => []),
      Promise.all(
        dateKeys.slice(-14).map((dk) =>
          redis
            .get(`stats:messages:${dk}`)
            .then((v) => [dk, Number(v || 0)] as const)
            .catch(() => [dk, 0] as const)
        )
      ),
    ]);

    const pdsMap = new Map(pdsDocs.map((d) => [String(d.date), d]));
    const redisMsgMap = new Map(redisMsgVals);
    const todayKey = now.toISOString().slice(0, 10);

    const chatSeries = dateKeys.map((date) => {
      const d = pdsMap.get(date);
      const pdsMsgs = Number(d?.chat?.messagesSent || 0);
      const redisMsgs = Number(redisMsgMap.get(date) || 0);
      const messagesSent = Math.max(pdsMsgs, redisMsgs);
      const dau = Number(d?.users?.dau || 0);
      const wau = Number(d?.users?.wau || 0);
      const mau = Number(d?.users?.mau || 0);
      return {
        date,
        label: date.slice(5),
        messagesSent,
        conversationsActive: Number(d?.chat?.conversationsActive || 0),
        callsMade: Number(d?.chat?.callsMade || 0),
        callMinutes: Number(Number(d?.chat?.callMinutes || 0).toFixed(1)),
        dau,
        wau,
        mau,
        stickinessPct: mau > 0 ? Math.round((dau / mau) * 100) : 0,
        msgsPerDau: dau > 0 ? Number((messagesSent / dau).toFixed(1)) : 0,
      };
    });

    const activeChatDays = chatSeries.filter((d) => d.messagesSent > 0 || d.dau > 0);
    const totalMessages = chatSeries.reduce((acc, d) => acc + d.messagesSent, 0);
    const todayMessages = chatSeries.find((d) => d.date === todayKey)?.messagesSent ?? 0;
    const totalCalls = chatSeries.reduce((acc, d) => acc + d.callsMade, 0);
    const totalCallMinutes = Number(chatSeries.reduce((acc, d) => acc + d.callMinutes, 0).toFixed(1));
    const peakDayObj = chatSeries.reduce((best, cur) => (cur.messagesSent > best.messagesSent ? cur : best), chatSeries[0]);
    const latestStatsDay = [...chatSeries].reverse().find((d) => d.dau > 0 || d.mau > 0);
    const avgStickinessPct =
      activeChatDays.length > 0
        ? Math.round(activeChatDays.reduce((acc, d) => acc + d.stickinessPct, 0) / activeChatDays.length)
        : 0;

    // Classify sessions & build per-user activity map + heatmap
    const sessionEntries: Array<{ category: PlatformCategoryId; os: string }> = [];
    const browserMap = new Map<string, number>();
    const versionMap = new Map<string, Set<string>>();
    const heatmap: number[][] = Array.from({ length: 7 }, () => Array(24).fill(0));
    const hourTotals = Array(24).fill(0);

    interface UserAgg {
      lastActiveMs: number;
      primary: ReturnType<typeof classifyUserAgent>;
      sessionCount: number;
      categories: Set<PlatformCategoryId>;
      categoryOsPairs: Map<string, { category: PlatformCategoryId; os: string }>;
    }
    const userAggMap = new Map<string, UserAgg>();

    for (const s of sessions) {
      const uid = String(s.userId || '');
      if (!uid) continue;
      const cls = classifyUserAgent(s.userAgent);
      sessionEntries.push({ category: cls.category, os: cls.os });
      browserMap.set(cls.browser, (browserMap.get(cls.browser) || 0) + 1);
      if (cls.category === 'desktop_app' && cls.appVersion) {
        let sSet = versionMap.get(cls.appVersion);
        if (!sSet) {
          sSet = new Set();
          versionMap.set(cls.appVersion, sSet);
        }
        sSet.add(uid);
      }

      const rawTs = s.lastActiveAt || s.lastUsedAt || s.updatedAt || s.createdAt;
      const tsMs = rawTs ? new Date(rawTs).getTime() : 0;
      if (tsMs > 0) {
        const dt = new Date(tsMs);
        if (dt >= sinceDate) {
          heatmap[dt.getUTCDay()][dt.getUTCHours()] += 1;
          hourTotals[dt.getUTCHours()] += 1;
        }
      }

      let ua = userAggMap.get(uid);
      if (!ua) {
        ua = {
          lastActiveMs: tsMs,
          primary: cls,
          sessionCount: 1,
          categories: new Set([cls.category]),
          categoryOsPairs: new Map([[`${cls.category}:${cls.os}`, { category: cls.category, os: cls.os }]]),
        };
        userAggMap.set(uid, ua);
      } else {
        ua.sessionCount += 1;
        ua.categories.add(cls.category);
        ua.categoryOsPairs.set(`${cls.category}:${cls.os}`, { category: cls.category, os: cls.os });
        if (tsMs >= ua.lastActiveMs) {
          ua.lastActiveMs = tsMs;
          ua.primary = cls;
        }
      }
    }

    // Deduplicate category count per user for reachUsers so category % = % of active users using that platform
    const uniqueUsersWithSessions = userAggMap.size;
    const reachCatUsers = new Map<PlatformCategoryId, Set<string>>();
    const reachOsUsers = new Map<string, Set<string>>();
    for (const [uid, ua] of userAggMap.entries()) {
      for (const pair of ua.categoryOsPairs.values()) {
        if (!reachCatUsers.has(pair.category)) reachCatUsers.set(pair.category, new Set());
        reachCatUsers.get(pair.category)!.add(uid);
        const key = `${pair.category}:${pair.os}`;
        if (!reachOsUsers.has(key)) reachOsUsers.set(key, new Set());
        reachOsUsers.get(key)!.add(uid);
      }
    }
    const reachBucket = {
      total: uniqueUsersWithSessions,
      categories: Array.from(reachCatUsers.entries())
        .map(([id, userSet]) => {
          const catCount = userSet.size;
          const children = Array.from(reachOsUsers.entries())
            .filter(([k]) => k.startsWith(`${id}:`))
            .map(([k, s]) => ({
              os: k.slice(id.length + 1),
              count: s.size,
              pctOfTotal: uniqueUsersWithSessions > 0 ? Number(((s.size / uniqueUsersWithSessions) * 100).toFixed(1)) : 0,
              pctOfCategory: catCount > 0 ? Number(((s.size / catCount) * 100).toFixed(1)) : 0,
            }))
            .sort((a, b) => b.count - a.count);
          return {
            id,
            label: CATEGORY_LABELS[id],
            count: catCount,
            pct: uniqueUsersWithSessions > 0 ? Number(((catCount / uniqueUsersWithSessions) * 100).toFixed(1)) : 0,
            children,
          };
        })
        .sort((a, b) => b.count - a.count),
    };

    const primaryEntries: Array<{ category: PlatformCategoryId; os: string }> = [];
    const deviceDistMap = new Map<number, number>();
    let singleDeviceUsers = 0;
    let multiDeviceUsers = 0;

    for (const ua of userAggMap.values()) {
      primaryEntries.push({ category: ua.primary.category, os: ua.primary.os });
      const n = ua.categories.size;
      deviceDistMap.set(n, (deviceDistMap.get(n) || 0) + 1);
      if (n > 1) multiDeviceUsers += 1;
      else singleDeviceUsers += 1;
    }

    const nowMs = now.getTime();
    const presence = {
      online5m: 0,
      active1h: 0,
      active24h: 0,
      active7d: 0,
      dormant: 0,
      neverSeen: 0,
      totalUsers: profiles.length,
    };

    const userRows = profiles
      .map((p) => {
        const ua = userAggMap.get(p.userId);
        const lastMs = ua?.lastActiveMs || 0;
        const diffMin = lastMs > 0 ? (nowMs - lastMs) / 60_000 : Infinity;
        let status: 'online' | 'active_1h' | 'active_24h' | 'active_7d' | 'dormant' | 'never';
        if (diffMin <= 5) {
          status = 'online';
          presence.online5m += 1;
        } else if (diffMin <= 60) {
          status = 'active_1h';
          presence.active1h += 1;
        } else if (diffMin <= 60 * 24) {
          status = 'active_24h';
          presence.active24h += 1;
        } else if (diffMin <= 60 * 24 * 7) {
          status = 'active_7d';
          presence.active7d += 1;
        } else if (lastMs > 0) {
          status = 'dormant';
          presence.dormant += 1;
        } else {
          status = 'never';
          presence.neverSeen += 1;
        }

        return {
          userId: p.userId,
          username: p.username,
          name: p.name ?? null,
          avatarUrl: resolveMediaUrl(p.avatarKey),
          verified: Boolean(p.verified),
          isBanned: Boolean(p.isBanned),
          lastActiveAt: lastMs > 0 ? new Date(lastMs).toISOString() : null,
          status,
          primaryCategory: ua?.primary.category ?? null,
          primaryCategoryLabel: ua?.primary.categoryLabel ?? null,
          primaryOs: ua?.primary.os ?? null,
          primaryBrowser: ua?.primary.browser ?? null,
          appVersion: ua?.primary.appVersion ?? null,
          sessionCount: ua?.sessionCount ?? 0,
          deviceCategories: ua ? Array.from(ua.categories) : [],
          createdAt: toIso(p.createdAt),
        };
      })
      .sort((a, b) => {
        const ta = a.lastActiveAt ? new Date(a.lastActiveAt).getTime() : 0;
        const tb = b.lastActiveAt ? new Date(b.lastActiveAt).getTime() : 0;
        return tb - ta;
      });

    const totalSessions = sessionEntries.length;
    const browsers = Array.from(browserMap.entries())
      .map(([name, count]) => ({
        name,
        count,
        pct: totalSessions > 0 ? Number(((count / totalSessions) * 100).toFixed(1)) : 0,
      }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    const totalDesktopVerUsers = Array.from(versionMap.values()).reduce((a, s) => a + s.size, 0);
    const desktopVersions = Array.from(versionMap.entries())
      .map(([version, set]) => ({
        version,
        users: set.size,
        pct: totalDesktopVerUsers > 0 ? Number(((set.size / totalDesktopVerUsers) * 100).toFixed(1)) : 0,
      }))
      .sort((a, b) => b.users - a.users);

    const peakHours = hourTotals
      .map((count, hour) => ({ hour, label: `${String(hour).padStart(2, '0')}:00 UTC`, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 3);

    return reply.send({
      days,
      chat: {
        series: chatSeries,
        summary: {
          totalMessages,
          todayMessages,
          avgDailyMessages: activeChatDays.length > 0 ? Math.round(totalMessages / activeChatDays.length) : 0,
          peakDay: peakDayObj?.messagesSent > 0 ? { date: peakDayObj.date, messages: peakDayObj.messagesSent } : null,
          totalCalls,
          totalCallMinutes,
          avgStickinessPct,
          latestDau: latestStatsDay?.dau ?? 0,
          latestWau: latestStatsDay?.wau ?? 0,
          latestMau: latestStatsDay?.mau ?? 0,
        },
      },
      platformShare: {
        primaryUsers: buildShareBucket(primaryEntries),
        reachUsers: reachBucket,
        sessions: buildShareBucket(sessionEntries),
      },
      browsers,
      desktopVersions,
      multiDevice: {
        singleDeviceUsers,
        multiDeviceUsers,
        multiDevicePct:
          singleDeviceUsers + multiDeviceUsers > 0
            ? Math.round((multiDeviceUsers / (singleDeviceUsers + multiDeviceUsers)) * 100)
            : 0,
        distribution: Array.from(deviceDistMap.entries())
          .map(([devices, users]) => ({ devices, users }))
          .sort((a, b) => a.devices - b.devices),
      },
      activityHeatmap: heatmap,
      peakHours,
      presence,
      users: userRows,
      checkedAt: new Date().toISOString(),
    });
  });

  // 14. SPACES ANALYTICS, VOICE MINUTES & SPACE AUDIT LOG
  app.get<{ Querystring: { days?: string } }>('/admin/spaces/analytics', async (request, reply) => {
    const days = Math.min(90, Math.max(7, Number(request.query?.days || 30)));
    const { spaces } = getDbs();

    const dateKeys: string[] = [];
    const now = new Date();
    for (let i = days - 1; i >= 0; i--) {
      dateKeys.push(new Date(now.getTime() - i * 86400_000).toISOString().slice(0, 10));
    }

    const [dailyDocs, spaceDocs, channelDocs, auditDocs] = await Promise.all([
      spaces
        .collection('space_daily_stats')
        .find({ date: { $gte: dateKeys[0] } })
        .sort({ date: 1 })
        .toArray()
        .catch(() => []),
      spaces
        .collection('spaces')
        .find({}, { projection: { name: 1, iconKey: 1, verified: 1, memberCount: 1, visibility: 1, category: 1 } })
        .toArray()
        .catch(() => []),
      spaces
        .collection('channels')
        .find({}, { projection: { name: 1, kind: 1, type: 1, spaceId: 1 } })
        .toArray()
        .catch(() => []),
      spaces
        .collection('space_audit_log')
        .find({})
        .sort({ createdAt: -1 })
        .limit(40)
        .toArray()
        .catch(() => []),
    ]);

    const spaceMap = new Map(spaceDocs.map((s) => [s._id.toString(), s]));
    const channelMap = new Map(channelDocs.map((c) => [c._id.toString(), c]));

    const channelKindCounts: Record<string, number> = { text: 0, voice: 0, announcement: 0, forum: 0 };
    for (const c of channelDocs) {
      const k = String(c.kind || c.type || 'text');
      channelKindCounts[k] = (channelKindCounts[k] || 0) + 1;
    }

    const dateAgg = new Map(
      dateKeys.map((date) => [
        date,
        { date, label: date.slice(5), voiceMinutes: 0, messages: 0, joins: 0, leaves: 0, activeMembers: 0, reactions: 0 },
      ])
    );

    const perSpaceAgg = new Map<
      string,
      {
        spaceId: string;
        voiceMinutes: number;
        messagesTotal: number;
        joins: number;
        leaves: number;
        reactions: number;
        peakActiveMembers: number;
        hourlyActive: number[];
      }
    >();

    const perChannelAgg = new Map<string, { channelId: string; spaceId: string; count: number; uniqueAuthorsMax: number }>();

    for (const d of dailyDocs) {
      const dateStr = String(d.date || '');
      const sid = String(d.spaceId || '');
      const vm = Number(d.voiceMinutes || 0);
      const msgs = Number(d.messages?.total || 0);
      const joins = Number(d.joins || 0);
      const leaves = Number(d.leaves || 0);
      const active = Number(d.members?.active || 0);
      const reacts = Number(d.reactions || 0);

      const dRow = dateAgg.get(dateStr);
      if (dRow) {
        dRow.voiceMinutes = Number((dRow.voiceMinutes + vm).toFixed(1));
        dRow.messages += msgs;
        dRow.joins += joins;
        dRow.leaves += leaves;
        dRow.activeMembers += active;
        dRow.reactions += reacts;
      }

      if (sid) {
        let sRow = perSpaceAgg.get(sid);
        if (!sRow) {
          sRow = {
            spaceId: sid,
            voiceMinutes: 0,
            messagesTotal: 0,
            joins: 0,
            leaves: 0,
            reactions: 0,
            peakActiveMembers: 0,
            hourlyActive: Array(24).fill(0),
          };
          perSpaceAgg.set(sid, sRow);
        }
        sRow.voiceMinutes = Number((sRow.voiceMinutes + vm).toFixed(1));
        sRow.messagesTotal += msgs;
        sRow.joins += joins;
        sRow.leaves += leaves;
        sRow.reactions += reacts;
        if (active > sRow.peakActiveMembers) sRow.peakActiveMembers = active;
        if (Array.isArray(d.hourlyActive)) {
          for (let h = 0; h < 24; h++) {
            sRow.hourlyActive[h] += Number(d.hourlyActive[h] || 0);
          }
        }
      }

      if (Array.isArray(d.messages?.perChannel)) {
        for (const pc of d.messages.perChannel) {
          const cid = String(pc.channelId || '');
          if (!cid) continue;
          const prev = perChannelAgg.get(cid);
          if (!prev) {
            perChannelAgg.set(cid, {
              channelId: cid,
              spaceId: sid,
              count: Number(pc.count || 0),
              uniqueAuthorsMax: Number(pc.uniqueAuthors || 0),
            });
          } else {
            prev.count += Number(pc.count || 0);
            prev.uniqueAuthorsMax = Math.max(prev.uniqueAuthorsMax, Number(pc.uniqueAuthors || 0));
          }
        }
      }
    }

    const leaderboard = spaceDocs
      .map((s) => {
        const sid = s._id.toString();
        const agg = perSpaceAgg.get(sid);
        return {
          spaceId: sid,
          name: String(s.name || 'Unnamed'),
          iconUrl: resolveMediaUrl(s.iconKey),
          verified: Boolean(s.verified),
          visibility: String(s.visibility || 'unlisted'),
          category: s.category ?? null,
          memberCount: Number(s.memberCount || 0),
          voiceMinutes: agg?.voiceMinutes ?? 0,
          messagesTotal: agg?.messagesTotal ?? 0,
          joins: agg?.joins ?? 0,
          leaves: agg?.leaves ?? 0,
          netJoins: (agg?.joins ?? 0) - (agg?.leaves ?? 0),
          reactions: agg?.reactions ?? 0,
          peakActiveMembers: agg?.peakActiveMembers ?? 0,
        };
      })
      .sort((a, b) => b.voiceMinutes - a.voiceMinutes || b.messagesTotal - a.messagesTotal || b.memberCount - a.memberCount);

    const topChannels = Array.from(perChannelAgg.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 15)
      .map((pc) => {
        const ch = channelMap.get(pc.channelId);
        const sp = spaceMap.get(pc.spaceId || String(ch?.spaceId || ''));
        return {
          channelId: pc.channelId,
          channelName: ch ? String(ch.name || 'unknown') : pc.channelId.slice(0, 8),
          kind: String(ch?.kind || ch?.type || 'text'),
          spaceId: sp ? sp._id.toString() : pc.spaceId,
          spaceName: sp ? String(sp.name || 'Unknown Space') : 'Unknown Space',
          messages: pc.count,
          uniqueAuthorsMax: pc.uniqueAuthorsMax,
        };
      });

    const dailySeries = Array.from(dateAgg.values());
    const totals = {
      spaces: spaceDocs.length,
      voiceMinutes: Number(dailySeries.reduce((a, d) => a + d.voiceMinutes, 0).toFixed(1)),
      messages: dailySeries.reduce((a, d) => a + d.messages, 0),
      joins: dailySeries.reduce((a, d) => a + d.joins, 0),
      leaves: dailySeries.reduce((a, d) => a + d.leaves, 0),
      reactions: dailySeries.reduce((a, d) => a + d.reactions, 0),
      channels: channelDocs.length,
      voiceChannels: channelKindCounts.voice || 0,
      textChannels: channelKindCounts.text || 0,
      announcementChannels: channelKindCounts.announcement || 0,
      forumChannels: channelKindCounts.forum || 0,
    };

    return reply.send({
      days,
      totals,
      dailySeries,
      leaderboard,
      topChannels,
      recentAuditLogs: auditDocs.map((a) => {
        const sp = spaceMap.get(String(a.spaceId || ''));
        return {
          id: a._id.toString(),
          spaceId: String(a.spaceId || ''),
          spaceName: sp ? String(sp.name || 'Space') : String(a.spaceId || '').slice(0, 8),
          action: String(a.action || ''),
          actorId: a.actorId ?? null,
          targetId: a.targetId ?? null,
          createdAt: toIso(a.createdAt),
        };
      }),
    });
  });

  // 15. MEDIA STORAGE, SOCIAL GRAPH, STICKER PACKS & VERIFICATION REQUESTS
  app.get('/admin/social-media-stats', async (_request, reply) => {
    const { core } = getDbs();
    const [
      mediaByType,
      topStorageUsers,
      recentMedia,
      profileVisitsCount,
      topVisitedAgg,
      followsCount,
      unfollowsCount,
      sharesByType,
      stickerPacks,
      verificationRequests,
    ] = await Promise.all([
      core
        .collection('user_media_library')
        .aggregate([
          {
            $group: {
              _id: { $ifNull: ['$mediaType', 'other'] },
              count: { $sum: 1 },
              totalBytes: { $sum: { $ifNull: ['$fileSize', 0] } },
            },
          },
          { $sort: { totalBytes: -1 } },
        ])
        .toArray()
        .catch(() => []),
      core
        .collection('user_media_library')
        .aggregate([
          {
            $group: {
              _id: '$userId',
              count: { $sum: 1 },
              totalBytes: { $sum: { $ifNull: ['$fileSize', 0] } },
            },
          },
          { $sort: { totalBytes: -1 } },
          { $limit: 10 },
        ])
        .toArray()
        .catch(() => []),
      core
        .collection('user_media_library')
        .find({}, { projection: { fileKey: 1, userId: 1, fileSize: 1, mediaType: 1, mimeType: 1, createdAt: 1 } })
        .sort({ createdAt: -1 })
        .limit(15)
        .toArray()
        .catch(() => []),
      core.collection('profile_visits').countDocuments({}).catch(() => 0),
      core
        .collection('profile_visits')
        .aggregate([
          { $group: { _id: '$visitedUserId', visits: { $sum: 1 }, visitors: { $addToSet: '$visitorId' } } },
          { $project: { visits: 1, uniqueVisitors: { $size: '$visitors' } } },
          { $sort: { visits: -1 } },
          { $limit: 10 },
        ])
        .toArray()
        .catch(() => []),
      core.collection('follows').countDocuments({}).catch(() => 0),
      core.collection('unfollow_events').countDocuments({}).catch(() => 0),
      core
        .collection('share_events')
        .aggregate([{ $group: { _id: { $ifNull: ['$contentType', 'other'] }, count: { $sum: 1 } } }, { $sort: { count: -1 } }])
        .toArray()
        .catch(() => []),
      core.collection('sticker_packs').find({}).sort({ installCount: -1, usageCount: -1 }).limit(30).toArray().catch(() => []),
      core.collection('verification_requests').find({}).sort({ createdAt: -1 }).limit(30).toArray().catch(() => []),
    ]);

    const uids = new Set<string>();
    for (const u of topStorageUsers) if (u._id) uids.add(String(u._id));
    for (const v of topVisitedAgg) if (v._id) uids.add(String(v._id));
    for (const m of recentMedia) if (m.userId) uids.add(String(m.userId));
    const pDocs =
      uids.size > 0
        ? await core
            .collection('profiles')
            .find({ userId: { $in: Array.from(uids) } }, { projection: { userId: 1, username: 1, name: 1, avatarKey: 1, verified: 1 } })
            .toArray()
            .catch(() => [])
        : [];
    const pMap = new Map(pDocs.map((p) => [p.userId, p]));
    const fmtUser = (id?: string) => {
      const uid = String(id || '');
      const p = pMap.get(uid);
      return {
        userId: uid,
        username: p?.username ?? uid.slice(0, 8),
        name: p?.name ?? null,
        avatarUrl: resolveMediaUrl(p?.avatarKey),
        verified: Boolean(p?.verified),
      };
    };

    const totalMediaFiles = mediaByType.reduce((a, m) => a + Number(m.count || 0), 0);
    const totalMediaBytes = mediaByType.reduce((a, m) => a + Number(m.totalBytes || 0), 0);
    const totalShares = sharesByType.reduce((a, s) => a + Number(s.count || 0), 0);

    return reply.send({
      storage: {
        totalFiles: totalMediaFiles,
        totalMb: Number((totalMediaBytes / (1024 * 1024)).toFixed(2)),
        byType: mediaByType.map((m) => ({
          type: String(m._id),
          count: Number(m.count || 0),
          mb: Number((Number(m.totalBytes || 0) / (1024 * 1024)).toFixed(2)),
        })),
        topUsers: topStorageUsers.map((u) => ({
          ...fmtUser(u._id),
          files: Number(u.count || 0),
          mb: Number((Number(u.totalBytes || 0) / (1024 * 1024)).toFixed(2)),
        })),
        recent: recentMedia.map((m) => ({
          id: m._id.toString(),
          user: fmtUser(m.userId),
          mediaType: String(m.mediaType || 'file'),
          mimeType: String(m.mimeType || ''),
          mb: Number((Number(m.fileSize || 0) / (1024 * 1024)).toFixed(2)),
          url: resolveMediaUrl(m.fileKey),
          createdAt: toIso(m.createdAt),
        })),
      },
      social: {
        profileVisits: profileVisitsCount,
        follows: followsCount,
        unfollows: unfollowsCount,
        netFollows: followsCount - unfollowsCount,
        totalShares,
        sharesByType: sharesByType.map((s) => ({ type: String(s._id), count: Number(s.count || 0) })),
        topVisited: topVisitedAgg.map((v) => ({
          ...fmtUser(v._id),
          visits: Number(v.visits || 0),
          uniqueVisitors: Number(v.uniqueVisitors || 0),
        })),
      },
      stickerPacks: stickerPacks.map((s) => ({
        id: s._id.toString(),
        name: String(s.name || 'Pack'),
        description: s.description ?? null,
        isPublic: Boolean(s.isPublic),
        installCount: Number(s.installCount || 0),
        usageCount: Number(s.usageCount || 0),
        shareCode: s.shareCode ?? null,
        coverUrl: resolveMediaUrl(s.coverStickerUrl || s.coverStickerKey),
        createdAt: toIso(s.createdAt),
      })),
      verificationRequests: verificationRequests.map((v) => ({
        id: v._id.toString(),
        userId: String(v.userId || ''),
        status: String(v.status || 'pending'),
        reason: v.reason ?? null,
        createdAt: toIso(v.createdAt),
      })),
    });
  });
};
