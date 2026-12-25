import 'dotenv/config';

const parseList = (raw: string | undefined): string[] =>
  (raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

export const config = {
  port: Number(process.env.PORT || 4010),
  nodeEnv: process.env.NODE_ENV || 'development',

  mongoCoreUrl: process.env.MONGO_CORE_URL || 'mongodb://localhost:27017/nebron_core',
  mongoSpacesUrl: process.env.MONGO_SPACES_URL || process.env.MONGO_CORE_URL || 'mongodb://localhost:27017/nebron_spaces',
  mongoAuthUrl: process.env.MONGO_AUTH_URL || process.env.MONGO_CORE_URL || 'mongodb://localhost:27017/nebron_auth',
  mongoBotsUrl: process.env.MONGO_BOTS_URL || process.env.MONGO_CORE_URL || 'mongodb://localhost:27017/nebron_bots',

  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',

  authUrl: (process.env.AUTH_URL || 'http://auth:4001').replace(/\/+$/, ''),
  coreUrl: (process.env.CORE_URL || 'http://core:4002').replace(/\/+$/, ''),
  chatUrl: (process.env.CHAT_URL || 'http://chat:4003').replace(/\/+$/, ''),
  voiceUrl: (process.env.VOICE_URL || 'http://voice:4004').replace(/\/+$/, ''),
  spacesUrl: (process.env.SPACES_URL || 'http://spaces:4005').replace(/\/+$/, ''),
  recommendationUrl: (process.env.RECOMMENDATION_URL || 'http://recommendation:4006').replace(/\/+$/, ''),
  notificationsUrl: (process.env.NOTIFICATIONS_URL || 'http://notifications:4008').replace(/\/+$/, ''),
  botGatewayUrl: (process.env.BOT_GATEWAY_URL || 'http://bot-gateway:4009').replace(/\/+$/, ''),
  uptimeKumaUrl: (process.env.UPTIME_KUMA_URL || 'http://uptime-kuma:3001').replace(/\/+$/, ''),

  internalToken: process.env.INTERNAL_TOKEN || '',
  r2PublicBaseUrl: (process.env.R2_PUBLIC_BASE_URL || 'https://s3.nebron.live/nebron-media').replace(/\/+$/, ''),

  sessionSecret: process.env.ADMIN_SESSION_SECRET || process.env.INTERNAL_TOKEN || 'dev-admin-secret-change-me',
  adminEmails: new Set(parseList(process.env.ADMIN_EMAILS).map((e) => e.toLowerCase())),
  adminUserIds: new Set(parseList(process.env.ADMIN_USER_IDS)),
  adminApiToken: process.env.ADMIN_API_TOKEN || '',

  allowedOrigins: parseList(
    process.env.ALLOWED_ORIGINS || 'https://admin.nebron.live,http://localhost:3002'
  ),
  cookieSecure: process.env.COOKIE_SECURE !== 'false',
};
