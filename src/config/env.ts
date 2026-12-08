import { z } from "zod";

const flag = z
  .string()
  .optional()
  .transform((v) => v === "1" || v === "true");

const EnvSchema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_ID: z.string().optional(),
  TELEGRAM_OPS_CHAT_ID: z.string().optional(),
  DATA_DIR: z.string().default("./data"),
  PROFILE_PATH: z.string().default("./config/profile.yaml"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  DRY_RUN: flag,
  /** AI judging: "codex" = ChatGPT subscription through the Codex CLI, "off" = structured pre-filter only. */
  AI_PROVIDER: z.enum(["off", "codex"]).default("off"),
  AI_MODEL: z.string().default("gpt-6-luna"),
  AI_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  AI_MAX_IMAGES: z.coerce.number().int().min(0).max(10).default(3),
  AI_TIMEOUT_SEC: z.coerce.number().int().positive().default(240),
  /** Codex login used by the bot (separate from your own Codex login). Defaults to DATA_DIR/codex. */
  CODEX_HOME: z.string().optional(),
  CODEX_BIN: z.string().default("codex"),
  /** Dashboard port inside the container (0 = off) and the address your phone uses to reach it (for SMS links). */
  /** Apify token for public Facebook groups, and the monthly spend cap (the free plan includes 5 USD). */
  APIFY_TOKEN: z.string().optional(),
  // Dedicated Gmail for portal alert e-mails and landlord replies (IMAP with an app password).
  GMAIL_USER: z.string().optional(),
  GMAIL_APP_PASSWORD: z.string().optional(),
  FACEBOOK_MONTHLY_BUDGET_USD: z.coerce.number().positive().default(4.5),
  /** Comma-separated source ids to switch off, e.g. "realitify,realingo". */
  DISABLED_SOURCES: z
    .string()
    .default("")
    .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean)),
  WEB_PORT: z.coerce.number().int().min(0).default(8080),
  PUBLIC_URL: z.string().default("http://remote-dev.example.ts.net:8787"),
});

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== ""));
  return EnvSchema.parse(cleaned);
}
