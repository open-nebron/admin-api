import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { getDbs } from '../db.js';
import {
  clearSessionCookie,
  isUserAuthorizedAdmin,
  requireAdmin,
  setSessionCookie,
  signSession,
} from '../auth.js';
import { resolveMediaUrl } from '../utils.js';

const exchangeSchema = z.object({
  code: z.string().min(1),
  codeVerifier: z.string().optional().default(''),
  redirectUri: z.string().url(),
});

export const authRoutes: FastifyPluginAsync = async (app) => {
  // GET /auth/zenuxs/config — proxies public Zenuxs OAuth client configuration
  app.get('/auth/zenuxs/config', async (_request, reply) => {
    const res = await fetch(`${config.authUrl}/auth/zenuxs/config`, {
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json();
    return reply.status(res.status).send(data);
  });

  // POST /auth/zenuxs/exchange — exchanges PKCE code & enforces admin RBAC
  app.post('/auth/zenuxs/exchange', async (request, reply) => {
    const parsed = exchangeSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: { code: 'invalid_payload', message: 'Invalid OAuth exchange payload' },
      });
    }

    const res = await fetch(`${config.authUrl}/auth/zenuxs/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(parsed.data),
      signal: AbortSignal.timeout(8000),
    });

    const data = (await res.json()) as {
      user?: { userId?: string; id?: string; email?: string | null; username?: string; name?: string | null };
      accessToken?: string;
      zenuxsUserId?: string;
      error?: { message?: string };
      message?: string;
    };

    if (!res.ok) {
      return reply.status(res.status).send({
        error: {
          code: 'oauth_exchange_failed',
          message: data?.error?.message || data?.message || 'OAuth exchange failed',
        },
      });
    }

    let jwtSub = '';
    let jwtEmail: string | null = null;
    if (data.accessToken) {
      try {
        const parts = data.accessToken.split('.');
        if (parts.length === 3 && parts[1]) {
          const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
            sub?: string;
            userId?: string;
            email?: string;
          };
          jwtSub = String(claims.sub || claims.userId || '');
          jwtEmail = claims.email ?? null;
        }
      } catch {
        // Ignore malformed token
      }
    }

    const userId = String(jwtSub || data.user?.userId || data.user?.id || '');
    const email = jwtEmail ?? data.user?.email ?? null;
    if (!userId) {
      return reply.status(401).send({
        error: { code: 'invalid_user', message: 'Could not determine authenticated user ID' },
      });
    }

    const allowed = await isUserAuthorizedAdmin(userId, email);
    if (!allowed) {
      return reply.status(403).send({
        error: {
          code: 'not_admin',
          message: 'Your account does not have Nebron Admin privileges.',
        },
      });
    }

    const { core } = getDbs();
    const profile = await core.collection('profiles').findOne(
      { userId },
      { projection: { username: 1, name: 1, avatarKey: 1 } }
    );

    const sessionPayload = {
      userId,
      username: profile?.username || data.user?.username || 'admin',
      name: profile?.name ?? data.user?.name ?? null,
      email,
      avatarUrl: resolveMediaUrl(profile?.avatarKey),
    };

    const token = signSession(sessionPayload);
    setSessionCookie(reply, token);

    return reply.status(200).send({
      admin: sessionPayload,
      token,
    });
  });

  // GET /auth/me
  app.get('/auth/me', { preHandler: [requireAdmin] }, async (request, reply) => {
    return reply.status(200).send({ admin: request.admin });
  });

  // POST /auth/logout
  app.post('/auth/logout', async (_request, reply) => {
    clearSessionCookie(reply);
    return reply.status(200).send({ ok: true });
  });
};
