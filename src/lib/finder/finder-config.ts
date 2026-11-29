/**
 * Agency Finder settings, read from the Worker's variables. Every default is the safe one: off, a dry
 * run, free tiers only, Canada only, personal addresses only, nothing loaded without an address check.
 * Each looser setting is a founder decision (AGENTS.md: spend and who is emailed need both yeses).
 */
export type FinderEnv = Partial<Record<
  | "FINDER_ENABLED" | "FINDER_DRY_RUN" | "FINDER_DRY_RUN_SITES" | "FINDER_US_ENABLED" | "FINDER_ALLOW_GENERIC" | "FINDER_ALLOW_UNVERIFIED"
  | "FINDER_PAID_AI" | "FINDER_GEMINI_MODEL" | "FINDER_GEMINI_DAILY_MAX" | "FINDER_DEEPSEEK_MODEL" | "FINDER_BATCH_ROWS" | "FINDER_BUFFER_DAYS"
  | "FINDER_CAMPAIGN_CA" | "FINDER_CAMPAIGN_US" | "PLACES_MONTHLY_MAX" | "GOOGLE_PLACES_API_KEY" | "GEMINI_API_KEY" | "DEEPSEEK_API_KEY"
  | "FCC_MAILING_ADDRESS", string>>;

/** Google's free Text Search Enterprise allowance. Going past it costs money. */
export const PLACES_FREE_MONTHLY = 1000;
/** The Campaigns loader takes at most this many rows at a time. */
export const MAX_BATCH_ROWS = 300;

export type FinderConfig = {
  enabled: boolean; dryRun: boolean; dryRunSites: number; usEnabled: boolean; allowGeneric: boolean; allowUnverified: boolean;
  placesKey: string | null; placesMonthlyMax: number;
  gemini: { key: string; model: string; dailyMax: number } | null;
  paidAi: { key: string; model: string } | null;
  batchRows: number; bufferDays: number; campaigns: { CA: string; US: string }; mailingAddress: string | null;
};

const on = (value: string | undefined) => value?.trim().toLowerCase() === "true";
const count = (value: string | undefined, fallback: number, max: number) => {
  const n = Number(value?.trim() || fallback);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
};

export function finderConfig(env: FinderEnv): FinderConfig {
  const geminiKey = env.GEMINI_API_KEY?.trim();
  const paidKey = env.DEEPSEEK_API_KEY?.trim();
  const paidModel = env.FINDER_DEEPSEEK_MODEL?.trim();
  return {
    enabled: on(env.FINDER_ENABLED),
    // Only the word "false" ends the dry run.
    dryRun: env.FINDER_DRY_RUN?.trim().toLowerCase() !== "false",
    dryRunSites: count(env.FINDER_DRY_RUN_SITES, 100, 1000),
    usEnabled: on(env.FINDER_US_ENABLED),
    allowGeneric: on(env.FINDER_ALLOW_GENERIC),
    allowUnverified: on(env.FINDER_ALLOW_UNVERIFIED),
    placesKey: env.GOOGLE_PLACES_API_KEY?.trim() || null,
    placesMonthlyMax: count(env.PLACES_MONTHLY_MAX, PLACES_FREE_MONTHLY, 10_000),
    gemini: geminiKey ? { key: geminiKey, model: env.FINDER_GEMINI_MODEL?.trim() || "gemini-2.5-flash-lite", dailyMax: count(env.FINDER_GEMINI_DAILY_MAX, 500, 5000) } : null,
    paidAi: on(env.FINDER_PAID_AI) && paidKey && paidModel ? { key: paidKey, model: paidModel } : null,
    batchRows: count(env.FINDER_BATCH_ROWS, MAX_BATCH_ROWS, MAX_BATCH_ROWS),
    bufferDays: count(env.FINDER_BUFFER_DAYS, 5, 20),
    campaigns: { CA: env.FINDER_CAMPAIGN_CA?.trim() || "agencies-ca", US: env.FINDER_CAMPAIGN_US?.trim() || "agencies-us" },
    mailingAddress: env.FCC_MAILING_ADDRESS?.trim() || null,
  };
}
