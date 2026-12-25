import { z } from 'zod';

export const platformConfigSchema = z.object({
  groups: z.object({
    maxUsersPerGroup: z.number().int().min(2).max(5000),
    maxGroupNameLength: z.number().int().min(10).max(200),
  }),
  spaces: z.object({
    maxUsersPerSpace: z.number().int().min(2).max(1_000_000),
    maxSpacesPerUser: z.number().int().min(1).max(500),
    maxChannelsPerSpace: z.number().int().min(5).max(500),
    maxRolesPerSpace: z.number().int().min(5).max(250),
    maxCustomEmojisPerSpace: z.number().int().min(0).max(500),
    maxAssetUploadMb: z.number().int().min(1).max(50),
  }),
  voice: z.object({
    maxUsersPerVc: z.number().int().min(2).max(500),
    maxUsersPerGroupCall: z.number().int().min(2).max(100),
    maxVcVideoStreams: z.number().int().min(1).max(100),
    maxCallDurationSeconds: z.number().int().min(60).max(86_400),
    voiceEnabled: z.boolean(),
  }),
  uploads: z.object({
    maxFileUploadMb: z.number().int().min(1).max(2048),
    maxImageUploadMb: z.number().int().min(1).max(200),
    maxVideoUploadMb: z.number().int().min(1).max(2048),
    maxAudioUploadMb: z.number().int().min(1).max(250),
    uploadsEnabled: z.boolean(),
  }),
  reels: z.object({
    maxVideoMb: z.number().int().min(1).max(1024),
    maxThumbnailMb: z.number().int().min(1).max(50),
    minDurationSeconds: z.number().int().min(1).max(60),
    maxDurationSeconds: z.number().int().min(10).max(600),
    maxCaptionLength: z.number().int().min(50).max(2200),
  }),
  stories: z.object({
    maxImageMb: z.number().int().min(1).max(100),
    maxVideoMb: z.number().int().min(1).max(500),
    maxDurationSeconds: z.number().int().min(5).max(120),
    ttlHours: z.number().int().min(1).max(168),
  }),
  posts: z.object({
    maxImageMb: z.number().int().min(1).max(100),
    maxCaptionLength: z.number().int().min(100).max(10_000),
  }),
  chat: z.object({
    maxMessageLength: z.number().int().min(200).max(20_000),
    wsMaxConnectionsPerUser: z.number().int().min(1).max(50),
    allowE2eOnlyMode: z.boolean(),
  }),
  rateLimits: z.object({
    messagesPerMinute: z.number().int().min(1).max(600),
    groupCreatesPerMinute: z.number().int().min(1).max(60),
    uploadsPerMinute: z.number().int().min(1).max(300),
    apiRequestsPerMinute: z.number().int().min(30).max(3000),
    loginAttemptsPerMinute: z.number().int().min(3).max(120),
  }),
  platform: z.object({
    maintenanceMode: z.boolean(),
    maintenanceMessage: z.string().max(400),
    registrationEnabled: z.boolean(),
    openCommunitiesEnabled: z.boolean(),
    maxBotsPerUser: z.number().int().min(0).max(100),
  }),
  mobileUpdate: z.object({
    enabled: z.boolean(),
    mode: z.enum(['none', 'optional', 'force']),
    latestVersion: z.string().regex(/^\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?$/, 'Use semver like 1.2.0'),
    minSupportedVersion: z.string().regex(/^\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?$/, 'Use semver like 1.0.0'),
    androidDownloadUrl: z.string().max(600),
    iosDownloadUrl: z.string().max(600),
    title: z.string().min(1).max(120),
    message: z.string().max(600),
    releaseNotes: z.string().max(2000),
    forceButtonText: z.string().min(1).max(40),
    dismissButtonText: z.string().min(1).max(40),
    allowSkipVersion: z.boolean(),
  }),
});

export type PlatformConfig = z.infer<typeof platformConfigSchema>;
export type PlatformConfigSection = keyof PlatformConfig;

export const DEFAULT_PLATFORM_CONFIG: PlatformConfig = {
  groups: {
    maxUsersPerGroup: 100,
    maxGroupNameLength: 100,
  },
  spaces: {
    maxUsersPerSpace: 10_000,
    maxSpacesPerUser: 25,
    maxChannelsPerSpace: 100,
    maxRolesPerSpace: 50,
    maxCustomEmojisPerSpace: 50,
    maxAssetUploadMb: 5,
  },
  voice: {
    maxUsersPerVc: 50,
    maxUsersPerGroupCall: 10,
    maxVcVideoStreams: 12,
    maxCallDurationSeconds: 7200,
    voiceEnabled: true,
  },
  uploads: {
    maxFileUploadMb: 100,
    maxImageUploadMb: 15,
    maxVideoUploadMb: 100,
    maxAudioUploadMb: 25,
    uploadsEnabled: true,
  },
  reels: {
    maxVideoMb: 50,
    maxThumbnailMb: 5,
    minDurationSeconds: 5,
    maxDurationSeconds: 120,
    maxCaptionLength: 300,
  },
  stories: {
    maxImageMb: 10,
    maxVideoMb: 50,
    maxDurationSeconds: 15,
    ttlHours: 24,
  },
  posts: {
    maxImageMb: 10,
    maxCaptionLength: 2000,
  },
  chat: {
    maxMessageLength: 4000,
    wsMaxConnectionsPerUser: 5,
    allowE2eOnlyMode: false,
  },
  rateLimits: {
    messagesPerMinute: 30,
    groupCreatesPerMinute: 5,
    uploadsPerMinute: 20,
    apiRequestsPerMinute: 300,
    loginAttemptsPerMinute: 15,
  },
  platform: {
    maintenanceMode: false,
    maintenanceMessage: '',
    registrationEnabled: true,
    openCommunitiesEnabled: true,
    maxBotsPerUser: 10,
  },
  mobileUpdate: {
    enabled: true,
    mode: 'none',
    latestVersion: '1.0.0',
    minSupportedVersion: '1.0.0',
    androidDownloadUrl: 'https://drive.zenuxs.in/s/3kiUNwBm7b46NoQ/download',
    iosDownloadUrl: '',
    title: 'Update available',
    message: 'A new version of Nebron is ready with fixes and improvements.',
    releaseNotes: '',
    forceButtonText: 'Update now',
    dismissButtonText: 'Later',
    allowSkipVersion: true,
  },
};

export const PLATFORM_CONFIG_REDIS_KEY = 'platform:config';
export const PLATFORM_CONFIG_CHANNEL = 'platform:config:updated';

export function mergeWithDefaults(partial: unknown): PlatformConfig {
  const input = partial && typeof partial === 'object' ? (partial as Record<string, any>) : {};
  const result: Record<string, any> = {};
  for (const key of Object.keys(DEFAULT_PLATFORM_CONFIG) as PlatformConfigSection[]) {
    result[key] = {
      ...DEFAULT_PLATFORM_CONFIG[key],
      ...(input[key] && typeof input[key] === 'object' ? input[key] : {}),
    };
  }
  const parsed = platformConfigSchema.safeParse(result);
  return parsed.success ? parsed.data : DEFAULT_PLATFORM_CONFIG;
}

export const partialPlatformConfigSchema = z
  .object({
    groups: platformConfigSchema.shape.groups.partial().optional(),
    spaces: platformConfigSchema.shape.spaces.partial().optional(),
    voice: platformConfigSchema.shape.voice.partial().optional(),
    uploads: platformConfigSchema.shape.uploads.partial().optional(),
    reels: platformConfigSchema.shape.reels.partial().optional(),
    stories: platformConfigSchema.shape.stories.partial().optional(),
    posts: platformConfigSchema.shape.posts.partial().optional(),
    chat: platformConfigSchema.shape.chat.partial().optional(),
    rateLimits: platformConfigSchema.shape.rateLimits.partial().optional(),
    platform: platformConfigSchema.shape.platform.partial().optional(),
    mobileUpdate: platformConfigSchema.shape.mobileUpdate.partial().optional(),
  })
  .strict();

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(3, pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = pa[i] ?? 0;
    const nb = pb[i] ?? 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}

export function computeConfigDiff(prev: PlatformConfig, next: PlatformConfig): Record<string, { from: unknown; to: unknown }> {
  const diff: Record<string, { from: unknown; to: unknown }> = {};
  for (const section of Object.keys(DEFAULT_PLATFORM_CONFIG) as PlatformConfigSection[]) {
    const prevSec = prev[section] as Record<string, unknown>;
    const nextSec = next[section] as Record<string, unknown>;
    for (const field of Object.keys(nextSec)) {
      if (prevSec[field] !== nextSec[field]) {
        diff[`${section}.${field}`] = { from: prevSec[field], to: nextSec[field] };
      }
    }
  }
  return diff;
}
