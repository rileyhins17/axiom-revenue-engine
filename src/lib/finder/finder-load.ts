/**
 * Each weekday from 6 am Toronto, one batch per campaign goes through the same loader as the Campaigns
 * screen. It is saved waiting for its approver: the finder never approves and never sends.
 */
import type { FinderConfig } from "@/lib/finder/finder-config";
import { loadList } from "@/lib/outreach/outreach-load";
import type { ProspectDb } from "@/lib/revenue-engine/engine-prospects-d1";

export const COLUMNS = ["email", "first_name", "studio", "observation", "city", "country", "site", "email_source_url", "fetched_at", "grade", "agency_type"] as const;
/** At most this share of a batch may be addresses on a server that accepts anything. */
export const CATCH_ALL_SHARE = 0.15;

export type LoadOutcome = { campaign: string; rows: number; note: string };

export type PassedRow = {
  domain: string; name: string; email: string; ownerName: string; observation: string; city: string; country: string; website: string;
  emailSourceUrl: string; fetchedAt: string; grade: string; agencyType: string; addressCheck: string;
};

/** Grade A first, then oldest first, with catch-all addresses held to their share of the batch. */
export function pickBatch(rows: PassedRow[], size: number): PassedRow[] {
  const sorted = [...rows].sort((a, b) => a.grade.localeCompare(b.grade) || a.fetchedAt.localeCompare(b.fetchedAt));
  const sure = sorted.filter((row) => row.addressCheck !== "catch_all").slice(0, size);
  const room = size - sure.length;
  // n catch-alls beside s others stay within the share when n <= s * share / (1 - share).
  const allowed = Math.min(room, Math.floor((sure.length * CATCH_ALL_SHARE) / (1 - CATCH_ALL_SHARE) + 1e-9));
  const catchAll = sorted.filter((row) => row.addressCheck === "catch_all").slice(0, allowed);
  return [...sure, ...catchAll];
}

const cell = (value: string) => `"${value.replace(/"/g, "\"\"").replace(/[\r\n]+/g, " ")}"`;

export function toCsv(rows: PassedRow[]) {
  return [COLUMNS.join(","), ...rows.map((row) => [row.email, row.ownerName.split(/\s+/)[0]!, row.name, row.observation, row.city.split(",")[0]!, row.country,
    row.website, row.emailSourceUrl, row.fetchedAt, row.grade, row.agencyType].map(cell).join(","))].join("\n");
}

export const torontoClock = (now: Date) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", hourCycle: "h23" })
    .formatToParts(now).map((part) => [part.type, part.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, weekend: parts.weekday === "Sat" || parts.weekday === "Sun", hour: Number(parts.hour) };
};

export async function loadDaily(db: ProspectDb, config: FinderConfig, deps: { now: Date; newId: () => string }): Promise<LoadOutcome[]> {
  const clock = torontoClock(deps.now);
  if (clock.weekend || clock.hour < 6) return [];
  const outcomes: LoadOutcome[] = [];
  for (const country of config.usEnabled ? ["CA", "US"] as const : ["CA"] as const) {
    const campaign = config.campaigns[country];
    if (await db.prepare(`SELECT 1 AS hit FROM "FinderLoad" WHERE "day" = ? AND "campaignKey" = ?`).bind(clock.day, campaign).first()) continue;
    const waiting = await db.prepare(`SELECT COUNT(*) AS n FROM "OutreachContact" c WHERE c."campaignKey" = ? AND c."status" = 'ready'`).bind(campaign).first<{ n: number }>();
    if ((waiting?.n ?? 0) >= config.batchRows * config.bufferDays) { outcomes.push({ campaign, rows: 0, note: "buffer full" }); continue; }
    const { results } = await db.prepare(`SELECT "domain","name","email","ownerName","observation","city","country","website","emailSourceUrl","fetchedAt","grade","agencyType","addressCheck"
        FROM "FinderSite" WHERE "status" = 'passed' AND "country" = ? AND "grade" IN ('A','B') AND ("addressCheck" <> 'unverified' OR ? = 1)
        ORDER BY "grade", "fetchedAt" LIMIT ?`).bind(country, config.allowUnverified ? 1 : 0, config.batchRows * 2).all<PassedRow>();
    const batch = pickBatch(results, config.batchRows);
    if (!batch.length) { outcomes.push({ campaign, rows: 0, note: "nothing ready to load" }); continue; }
    const result = await loadList(db, { campaign, name: `Finder ${country} ${clock.day}`, csv: toCsv(batch), save: true }, {
      loadedBy: "Agency Finder", now: deps.now, newId: deps.newId, mailingAddress: config.mailingAddress,
      // Each address's mail server was checked when the site was judged, so the loader looks nothing up.
      checkMail: async () => ({ noMailServer: new Map(), unreadable: [] }),
      domainLimit: batch.length,
    });
    // A refused load is not recorded, so it is tried again once the campaign is fixed.
    if (!result.ok) { outcomes.push({ campaign, rows: 0, note: result.error }); continue; }
    const at = deps.now.toISOString();
    await db.prepare(`INSERT OR IGNORE INTO "FinderLoad" ("day","campaignKey","batchId","rows","at") VALUES (?,?,?,?,?)`).bind(clock.day, campaign, result.batchId, result.rows, at).run();
    await db.prepare(`UPDATE "FinderSite" SET "status" = 'loaded', "batchId" = ?, "updatedAt" = ? WHERE "domain" IN (SELECT value FROM json_each(?))`)
      .bind(result.batchId, at, JSON.stringify(batch.map((row) => row.domain))).run();
    outcomes.push({ campaign, rows: result.rows, note: `loaded, waiting for approval (${result.ready} ready, ${result.held} held)` });
  }
  return outcomes;
}

/** The Finder's own numbers, for the screen and for anyone reading the database. */
export async function finderStats(db: ProspectDb, month: string) {
  const sites = await db.prepare(`SELECT COUNT(*) AS found, SUM("status" <> 'queued') AS read, SUM("status" = 'passed') AS waiting, SUM("status" = 'loaded') AS loaded,
      SUM("grade" = 'A') AS gradeA, SUM("grade" = 'B') AS gradeB, SUM("addressCheck" = 'ok') AS verified FROM "FinderSite"`).bind().first<Record<string, number | null>>();
  const places = await db.prepare(`SELECT "requests" FROM "PlacesUsage" WHERE "month" = ?`).bind(month).first<{ requests: number }>();
  const ai = await db.prepare(`SELECT "lane", SUM("requests") AS requests FROM "FinderAiUsage" WHERE substr("day",1,7) = ? GROUP BY "lane"`).bind(month).all<{ lane: string; requests: number }>();
  return { sites: Object.fromEntries(Object.entries(sites ?? {}).map(([key, value]) => [key, value ?? 0])), placesRequests: places?.requests ?? 0, ai: ai.results };
}
