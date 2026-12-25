import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { getDbs } from './db.js';

export const SESSION_COOKIE_NAME = 'nebron_admin_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

export interface AdminSessionPayload {
  userId: string;
  username: string;
  name: string | null;
  email: string | null;
  avatarUrl: string | null;
  exp: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    admin?: AdminSessionPayload;
  }
}

export function signSession(payload: Omit<AdminSessionPayload, 'exp'>): string {
  const full: AdminSessionPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
  };
  const body = Buffer.from(JSON.stringify(full)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(body)
    .digest('base64url');
  return `${body}.${sig}`;
}

export function verifySession(token: string | undefined): AdminSessionPayload | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expected = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(body)
    .digest('base64url');
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as AdminSessionPayload;
    if (!parsed.userId || !parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function isUserAuthorizedAdmin(userId: string, email?: string | null): Promise<boolean> {
  if (config.adminUserIds.has(userId)) return true;
  if (email && config.adminEmails.has(email.toLowerCase())) return true;

  try {
    const { core, auth } = getDbs();
    const profile = await core.collection('profiles').findOne(
      { userId },
      { projection: { isAdmin: 1, role: 1 } }
    );
    if (profile?.isAdmin === true || profile?.role === 'admin') return true;

    const authUser = await auth.collection('users').findOne(
      { $or: [{ id: userId }, { userId }] },
      { projection: { email: 1, role: 1, isAdmin: 1 } }
    );
    if (authUser?.isAdmin === true || authUser?.role === 'admin') return true;
    if (authUser?.email && config.adminEmails.has(String(authUser.email).toLowerCase())) return true;
  } catch {
    return false;
  }

  return false;
}

export async function requireAdmin(request: FastifyRequest, reply: FastifyReply) {
  // Optional static admin token for CLI / automation
  const apiToken = request.headers['x-admin-token'] as string | undefined;
  if (config.adminApiToken && apiToken && apiToken === config.adminApiToken) {
    request.admin = {
      userId: 'system',
      username: 'system',
      name: 'System API',
      email: null,
      avatarUrl: null,
      exp: Math.floor(Date.now() / 1000) + 60,
    };
    return;
  }

  const bearer = request.headers.authorization?.replace(/^Bearer\s+/i, '').trim();
  const cookieToken = request.cookies?.[SESSION_COOKIE_NAME];
  const session = verifySession(cookieToken || bearer);
  if (!session) {
    return reply.status(401).send({
      error: { code: 'unauthorized', message: 'Admin authentication required' },
    });
  }

  request.admin = session;
}

export function setSessionCookie(reply: FastifyReply, token: string) {
  reply.setCookie(SESSION_COOKIE_NAME, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'none',
    secure: config.cookieSecure,
    maxAge: SESSION_TTL_SECONDS,
  });
}

export function clearSessionCookie(reply: FastifyReply) {
  reply.clearCookie(SESSION_COOKIE_NAME, {
    path: '/',
    httpOnly: true,
    sameSite: 'none',
    secure: config.cookieSecure,
  });
}

export async function recordAuditLog(params: {
  actor: AdminSessionPayload;
  action: string;
  targetType: string;
  targetId: string;
  details?: Record<string, unknown>;
  ip?: string;
}) {
  try {
    const { core } = getDbs();
    await core.collection('admin_audit_logs').insertOne({
      actorId: params.actor.userId,
      actorUsername: params.actor.username,
      actorName: params.actor.name || params.actor.username,
      action: params.action,
      targetType: params.targetType,
      targetId: params.targetId,
      details: params.details ?? {},
      ip: params.ip ?? null,
      createdAt: new Date(),
    });
  } catch {
    // Never fail mutation due to audit write error
  }
}
