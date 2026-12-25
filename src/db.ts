import { MongoClient, type Db } from 'mongodb';
import { Redis } from 'ioredis';
import { config } from './config.js';

export interface DbBundle {
  core: Db;
  spaces: Db;
  auth: Db;
  bots: Db;
  redis: Redis;
  close: () => Promise<void>;
}

let cachedBundle: DbBundle | null = null;

function extractDbName(url: string, fallback: string): string {
  try {
    const parsed = new URL(url);
    const name = parsed.pathname.replace(/^\/+/, '').split('?')[0];
    return name || fallback;
  } catch {
    return fallback;
  }
}

export async function connectDbs(): Promise<DbBundle> {
  if (cachedBundle) return cachedBundle;

  const clientMap = new Map<string, MongoClient>();
  const getClient = async (url: string): Promise<MongoClient> => {
    const existing = clientMap.get(url);
    if (existing) return existing;
    const client = new MongoClient(url, {
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 8000,
    });
    await client.connect();
    clientMap.set(url, client);
    return client;
  };

  const [coreClient, spacesClient, authClient, botsClient] = await Promise.all([
    getClient(config.mongoCoreUrl),
    getClient(config.mongoSpacesUrl),
    getClient(config.mongoAuthUrl),
    getClient(config.mongoBotsUrl),
  ]);

  const core = coreClient.db(extractDbName(config.mongoCoreUrl, 'nebron_core'));
  const spaces = spacesClient.db(extractDbName(config.mongoSpacesUrl, 'nebron_spaces'));
  const auth = authClient.db(extractDbName(config.mongoAuthUrl, 'nebron_auth'));
  const bots = botsClient.db(extractDbName(config.mongoBotsUrl, 'nebron_bots'));

  const redis = new Redis(config.redisUrl, {
    maxRetriesPerRequest: 2,
    enableReadyCheck: false,
    lazyConnect: false,
  });
  redis.on('error', () => {
    // Non-fatal; health endpoint reports Redis status
  });

  // Ensure audit log index exists
  await core
    .collection('admin_audit_logs')
    .createIndex({ createdAt: -1 })
    .catch(() => undefined);

  cachedBundle = {
    core,
    spaces,
    auth,
    bots,
    redis,
    close: async () => {
      await Promise.all(Array.from(clientMap.values()).map((c) => c.close().catch(() => undefined)));
      redis.disconnect();
      cachedBundle = null;
    },
  };

  return cachedBundle;
}

export function getDbs(): DbBundle {
  if (!cachedBundle) {
    throw new Error('Databases not initialized');
  }
  return cachedBundle;
}
