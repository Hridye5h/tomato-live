import { z } from 'zod';

/** The value in .env.example. It is public, so production refuses it. */
const EXAMPLE_JWT_SECRET = 'local-development-only-change-me-please';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  JWT_SECRET: z.string().min(32),
  PAYMENT_WEBHOOK_SECRET: z.string().min(16),
  MOCK_PAYMENTS_ENABLED: z.stringbool().default(false),
  AUTO_ACCEPT_ON_PAYMENT: z.stringbool().default(false),
  EVAL_HOOKS_ENABLED: z.stringbool().default(false),
  RATE_LIMIT_ENABLED: z.stringbool().default(true),
  /** Without a key, support answers from templates. */
  ANTHROPIC_API_KEY: z.string().trim().optional().transform((key) => key || undefined),
  OPENROUTER_API_KEY: z.string().trim().optional().transform((key) => key || undefined),
  SUPPORT_MODEL: z.string().min(1).default('claude-opus-5-6'),
}).refine((c) => c.NODE_ENV !== 'production' || c.JWT_SECRET !== EXAMPLE_JWT_SECRET, {
  path: ['JWT_SECRET'],
  message: 'must not be the example value in production',
});

export type Config = z.infer<typeof schema>;

/** Reads the environment once at startup, so a bad setting stops the boot instead of failing a request later. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    // Names and reasons only: the values may be secrets.
    const problems = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment:\n${problems.join('\n')}`);
  }
  return result.data;
}
