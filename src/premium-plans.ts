import { z } from 'zod';

export const PLAN_IDS = ['free', 'crystel_lite', 'crystel'] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export const planLimitsSchema = z.object({
  maxFileUploadMb: z.number().int().min(1).max(2048),
  maxImageUploadMb: z.number().int().min(1).max(200),
  maxVideoUploadMb: z.number().int().min(1).max(2048),
  maxAudioUploadMb: z.number().int().min(1).max(250),
  maxReelVideoMb: z.number().int().min(1).max(1024),
  maxReelDurationSeconds: z.number().int().min(10).max(600),
  maxStoryDurationSeconds: z.number().int().min(5).max(120),
  maxMessageLength: z.number().int().min(200).max(20_000),
  maxSpacesJoined: z.number().int().min(1).max(500),
  maxSpacesOwned: z.number().int().min(1).max(200),
  maxUsersPerGroup: z.number().int().min(2).max(5000),
  messagesPerMinute: z.number().int().min(1).max(600),
  maxStreamQuality: z.enum(['720p', '1080p', '1440p', '4k']),
  maxStreamFps: z.union([z.literal(30), z.literal(60)]),
  includedBoosts: z.number().int().min(0).max(50),
  boostDiscountPct: z.number().int().min(0).max(100),
  customEmojisEverywhere: z.boolean(),
  animatedAvatar: z.boolean(),
  profileBanner: z.boolean(),
  customProfileTheme: z.boolean(),
  badgeEnabled: z.boolean(),
  customSoundboard: z.boolean(),
  hdAudio: z.boolean(),
});

export const premiumPlanSchema = z.object({
  id: z.enum(PLAN_IDS),
  enabled: z.boolean(),
  highlighted: z.boolean(),
  sortOrder: z.number().int().min(0).max(99),
  name: z.string().min(1).max(60),
  tagline: z.string().max(160),
  badgeLabel: z.string().max(32),
  badgeColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use hex color like #a855f7'),
  monthlyPriceInr: z.number().min(0).max(100_000),
  yearlyPriceInr: z.number().min(0).max(1_000_000),
  monthlyPriceUsd: z.number().min(0).max(1000),
  yearlyPriceUsd: z.number().min(0).max(10_000),
  trialDays: z.number().int().min(0).max(90),
  features: z.array(z.string().min(1).max(140)).max(24),
  limits: planLimitsSchema,
});

export const updatePremiumPlanSchema = premiumPlanSchema
  .omit({ id: true })
  .partial()
  .extend({
    limits: planLimitsSchema.partial().optional(),
  });

export type PlanLimits = z.infer<typeof planLimitsSchema>;
export type PremiumPlan = z.infer<typeof premiumPlanSchema>;

export const PREMIUM_PLANS_REDIS_KEY = 'platform:plans';

export const DEFAULT_PREMIUM_PLANS: Record<PlanId, PremiumPlan> = {
  free: {
    id: 'free',
    enabled: true,
    highlighted: false,
    sortOrder: 0,
    name: 'Free',
    tagline: 'Everything you need to chat, join spaces, and post.',
    badgeLabel: '',
    badgeColor: '#71717a',
    monthlyPriceInr: 0,
    yearlyPriceInr: 0,
    monthlyPriceUsd: 0,
    yearlyPriceUsd: 0,
    trialDays: 0,
    features: [
      'Up to 25 MB file uploads',
      'Standard 720p 30fps screen share',
      'Join up to 25 spaces',
      'Up to 60s reels',
    ],
    limits: {
      maxFileUploadMb: 25,
      maxImageUploadMb: 10,
      maxVideoUploadMb: 25,
      maxAudioUploadMb: 10,
      maxReelVideoMb: 50,
      maxReelDurationSeconds: 60,
      maxStoryDurationSeconds: 15,
      maxMessageLength: 2000,
      maxSpacesJoined: 25,
      maxSpacesOwned: 5,
      maxUsersPerGroup: 50,
      messagesPerMinute: 30,
      maxStreamQuality: '720p',
      maxStreamFps: 30,
      includedBoosts: 0,
      boostDiscountPct: 0,
      customEmojisEverywhere: false,
      animatedAvatar: false,
      profileBanner: false,
      customProfileTheme: false,
      badgeEnabled: false,
      customSoundboard: false,
      hdAudio: false,
    },
  },
  crystel_lite: {
    id: 'crystel_lite',
    enabled: true,
    highlighted: false,
    sortOrder: 1,
    name: 'Crystel Lite',
    tagline: 'Essential perks, bigger uploads, and custom emojis.',
    badgeLabel: 'LITE',
    badgeColor: '#38bdf8',
    monthlyPriceInr: 149,
    yearlyPriceInr: 1490,
    monthlyPriceUsd: 1.99,
    yearlyPriceUsd: 19.99,
    trialDays: 0,
    features: [
      'Custom emojis anywhere',
      '50 MB uploads in chat & spaces',
      'Crystel Lite profile badge',
      '1080p 30fps screen share',
      '4,000 character messages',
      'Up to 120s reels',
    ],
    limits: {
      maxFileUploadMb: 50,
      maxImageUploadMb: 25,
      maxVideoUploadMb: 50,
      maxAudioUploadMb: 25,
      maxReelVideoMb: 100,
      maxReelDurationSeconds: 120,
      maxStoryDurationSeconds: 30,
      maxMessageLength: 4000,
      maxSpacesJoined: 50,
      maxSpacesOwned: 15,
      maxUsersPerGroup: 100,
      messagesPerMinute: 60,
      maxStreamQuality: '1080p',
      maxStreamFps: 30,
      includedBoosts: 0,
      boostDiscountPct: 10,
      customEmojisEverywhere: true,
      animatedAvatar: false,
      profileBanner: false,
      customProfileTheme: false,
      badgeEnabled: true,
      customSoundboard: false,
      hdAudio: true,
    },
  },
  crystel: {
    id: 'crystel',
    enabled: true,
    highlighted: true,
    sortOrder: 2,
    name: 'Crystel',
    tagline: 'The full Nebron experience with HD streaming, boosts, and custom flair.',
    badgeLabel: 'CRYSTEL',
    badgeColor: '#a855f7',
    monthlyPriceInr: 349,
    yearlyPriceInr: 3490,
    monthlyPriceUsd: 4.99,
    yearlyPriceUsd: 49.99,
    trialDays: 7,
    features: [
      '500 MB file & video uploads',
      '4K 60fps screen share & HD audio',
      'Animated avatar, banner & profile theme',
      '2 included Space Boosts + 30% extra off',
      'Custom emojis & soundboard anywhere',
      'Up to 300s reels & 60s stories',
      'Crystel profile badge',
    ],
    limits: {
      maxFileUploadMb: 500,
      maxImageUploadMb: 50,
      maxVideoUploadMb: 500,
      maxAudioUploadMb: 100,
      maxReelVideoMb: 250,
      maxReelDurationSeconds: 300,
      maxStoryDurationSeconds: 60,
      maxMessageLength: 8000,
      maxSpacesJoined: 150,
      maxSpacesOwned: 50,
      maxUsersPerGroup: 250,
      messagesPerMinute: 120,
      maxStreamQuality: '4k',
      maxStreamFps: 60,
      includedBoosts: 2,
      boostDiscountPct: 30,
      customEmojisEverywhere: true,
      animatedAvatar: true,
      profileBanner: true,
      customProfileTheme: true,
      badgeEnabled: true,
      customSoundboard: true,
      hdAudio: true,
    },
  },
};

export function mergePlanWithDefault(id: PlanId, partial: unknown): PremiumPlan {
  const base = DEFAULT_PREMIUM_PLANS[id];
  const inp = partial && typeof partial === 'object' ? (partial as Record<string, any>) : {};
  const merged = {
    ...base,
    ...inp,
    id,
    limits: {
      ...base.limits,
      ...(inp.limits && typeof inp.limits === 'object' ? inp.limits : {}),
    },
  };
  const parsed = premiumPlanSchema.safeParse(merged);
  return parsed.success ? parsed.data : base;
}

export const grantSubscriptionSchema = z.object({
  userId: z.string().min(1).max(120),
  planId: z.enum(['crystel_lite', 'crystel']),
  billingCycle: z.enum(['monthly', 'yearly', 'lifetime', 'custom']),
  durationDays: z.number().int().min(1).max(3650).optional(),
  note: z.string().max(300).optional(),
});
