import dns from 'dns';
import dotenv from 'dotenv';
import path from 'path';
import { z } from 'zod';

// Prefer IPv4 DNS results first to avoid Node 24 undici IPv6 connect timeouts on dual-stack hosts
dns.setDefaultResultOrder('ipv4first');

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(3000),
  API_PREFIX: z.string().default('/api/v1'),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  DIRECT_URL: z.string().optional(),
  READONLY_DATABASE_URL: z.string().optional(),

  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 chars'),
  JWT_EXPIRES_IN: z.string().default('7d'),
  JWT_REFRESH_SECRET: z.string().min(32, 'JWT_REFRESH_SECRET must be at least 32 chars'),
  JWT_REFRESH_EXPIRES_IN: z.string().default('30d'),

  TELEGRAM_BOT_TOKEN: z.string().min(1, 'TELEGRAM_BOT_TOKEN is required'),
  TELEGRAM_WEBHOOK_URL: z.string().optional(),
  TELEGRAM_WEBHOOK_SECRET: z.string().optional(),
  TELEGRAM_ALLOWED_GROUP_IDS: z.string().default(''),

  GEMINI_API_KEY: z.string().min(1, 'GEMINI_API_KEY is required'),
  GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),
  GEMINI_ANALYST_MODEL: z.string().default('gemini-3.5-flash-lite'),
  GEMINI_TTS_MODEL: z.string().default('gemini-3.8-flash-tts'),
  TTS_PROVIDER: z.enum(['gemini', 'google-cloud', 'none']).default('gemini'),
  GOOGLE_CLOUD_TTS_KEY: z.string().optional(),
  DEFAULT_LANGUAGE: z.string().default('ml-IN'),
  VOICE_REPLY_MODE: z.enum(['both', 'voice', 'text']).default('both'),
  VOICE_MAX_DURATION_SEC: z.coerce.number().int().min(5).max(300).default(120),
  VOICE_MAX_BYTES: z.coerce.number().int().min(1024).default(10 * 1024 * 1024),
  ANALYST_QUERY_TIMEOUT_MS: z.coerce.number().int().min(500).max(15000).default(5000),
  ANALYST_MAX_ROWS: z.coerce.number().int().min(1).max(200).default(100),
  ANALYST_RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).max(120).default(15),

  LATE_GRACE_MINUTES: z.coerce.number().default(5),
  OVERTIME_THRESHOLD_MINUTES: z.coerce.number().default(30),
  AI_CONFIDENCE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.75),

  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  FRONTEND_URL: z.string().optional(),

  RATE_LIMIT_WINDOW_MS: z.coerce.number().default(900000),
  RATE_LIMIT_MAX: z.coerce.number().default(100),
});

function validateEnv() {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    console.error('❌ Invalid environment variables:');
    result.error.issues.forEach((issue) => {
      console.error(`  ${issue.path.join('.')}: ${issue.message}`);
    });
    process.exit(1);
  }
  return result.data;
}

export const env = validateEnv();

export const config = {
  nodeEnv: env.NODE_ENV,
  port: env.PORT,
  apiPrefix: env.API_PREFIX,
  isDev: env.NODE_ENV === 'development',
  isProd: env.NODE_ENV === 'production',
  isTest: env.NODE_ENV === 'test',

  db: {
    url: env.DATABASE_URL,
    directUrl: env.DIRECT_URL,
    readonlyUrl: env.READONLY_DATABASE_URL?.trim() || env.DIRECT_URL?.trim() || env.DATABASE_URL,
  },

  jwt: {
    secret: env.JWT_SECRET,
    expiresIn: env.JWT_EXPIRES_IN,
    refreshSecret: env.JWT_REFRESH_SECRET,
    refreshExpiresIn: env.JWT_REFRESH_EXPIRES_IN,
  },

  telegram: {
    botToken: env.TELEGRAM_BOT_TOKEN,
    webhookUrl:
      env.TELEGRAM_WEBHOOK_URL?.trim() ||
      (process.env.RENDER_EXTERNAL_URL
        ? `${process.env.RENDER_EXTERNAL_URL.replace(/\/$/, '')}/webhook/telegram`
        : undefined),
    webhookSecret: env.TELEGRAM_WEBHOOK_SECRET?.trim() || undefined,
    allowedGroupIds: env.TELEGRAM_ALLOWED_GROUP_IDS
      ? env.TELEGRAM_ALLOWED_GROUP_IDS.split(',').map((id) => id.trim()).filter(Boolean)
      : [],
  },

  gemini: {
    apiKey: env.GEMINI_API_KEY,
    model: env.GEMINI_MODEL,
    analystModel: env.GEMINI_ANALYST_MODEL,
    ttsModel: env.GEMINI_TTS_MODEL,
  },

  voice: {
    ttsProvider: env.TTS_PROVIDER,
    googleCloudTtsKey: env.GOOGLE_CLOUD_TTS_KEY?.trim() || undefined,
    defaultLanguage: env.DEFAULT_LANGUAGE,
    defaultReplyMode: env.VOICE_REPLY_MODE,
    maxDurationSec: env.VOICE_MAX_DURATION_SEC,
    maxBytes: env.VOICE_MAX_BYTES,
  },

  analyst: {
    queryTimeoutMs: env.ANALYST_QUERY_TIMEOUT_MS,
    maxRows: env.ANALYST_MAX_ROWS,
    rateLimitPerMinute: env.ANALYST_RATE_LIMIT_PER_MIN,
  },

  attendance: {
    lateGraceMinutes: env.LATE_GRACE_MINUTES,
    overtimeThresholdMinutes: env.OVERTIME_THRESHOLD_MINUTES,
    aiConfidenceThreshold: env.AI_CONFIDENCE_THRESHOLD,
  },

  cors: {
    origin: env.CORS_ORIGIN,
  },

  frontendUrl: (
    env.FRONTEND_URL ||
    env.CORS_ORIGIN.split(',')[0].trim() ||
    'http://localhost:5173'
  ).replace(/\/$/, ''),

  rateLimit: {
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.RATE_LIMIT_MAX,
  },
} as const;
