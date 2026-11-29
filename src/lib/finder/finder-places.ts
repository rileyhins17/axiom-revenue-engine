/**
 * One Google Places Text Search request per call, walking the grid in FinderCell. The month's count is
 * taken before the request is sent, so it can never be under-counted or pass the monthly maximum.
 */
import { z } from "zod";

import type { FinderConfig } from "@/lib/finder/finder-config";
import { neverEmailDomain, orgDomain } from "@/lib/finder/finder-domains";
import type { FinderFetch } from "@/lib/finder/finder-site";
import type { ProspectDb } from "@/lib/revenue-engine/engine-prospects-d1";

export const PLACES_URL = "https://places.googleapis.com/v1/places:searchText";
/** websiteUri makes this a Text Search Enterprise request. */
export const FIELD_MASK = "places.id,places.displayName,places.websiteUri,places.formattedAddress,places.businessStatus,nextPageToken";
export const PAGES_PER_CELL = 3;

const ResponseSchema = z.object({
  places: z.array(z.object({
    id: z.string().max(300), displayName: z.object({ text: z.string() }).partial().optional(), websiteUri: z.string().max(2000).optional(),
    formattedAddress: z.string().optional(), businessStatus: z.string().optional(),
  }).passthrough()).optional(),
  nextPageToken: z.string().max(20_000).optional(),
}).passthrough();

export type DiscoverResult = { status: "searched" | "no_key" | "month_cap" | "grid_done" | "error"; found: number; added: number; detail?: string };

async function reserve(db: ProspectDb, month: string, max: number) {
  await db.prepare(`INSERT OR IGNORE INTO "PlacesUsage" ("month","requests") VALUES (?,0)`).bind(month).run();
  return Boolean(await db.prepare(`UPDATE "PlacesUsage" SET "requests" = "requests" + 1 WHERE "month" = ? AND "requests" < ? RETURNING "requests"`).bind(month, max).first());
}

/** Domains among these that any campaign, the do-not-email list or an earlier find already has. */
export async function knownDomains(db: ProspectDb, domains: string[]): Promise<Set<string>> {
  if (!domains.length) return new Set();
  const { results } = await db.prepare(`SELECT j.value AS domain FROM json_each(?) j WHERE
      EXISTS (SELECT 1 FROM "AgencySeen" WHERE "domain" = j.value)
      OR EXISTS (SELECT 1 FROM "FinderSite" WHERE "domain" = j.value)
      OR EXISTS (SELECT 1 FROM "EngineEmailSuppression" s WHERE substr(s."email", instr(s."email", '@') + 1) = j.value)
      OR EXISTS (SELECT 1 FROM "OutreachContact" o WHERE substr(o."email", instr(o."email", '@') + 1) = j.value)`)
    .bind(JSON.stringify(domains)).all<{ domain: string }>();
  return new Set(results.map((row) => row.domain));
}

export async function discover(db: ProspectDb, config: FinderConfig, fetchImpl: FinderFetch, now: Date, runId: string): Promise<DiscoverResult> {
  if (!config.placesKey) return { status: "no_key", found: 0, added: 0 };
  const cursor = await db.prepare(`SELECT "cellIndex","pageToken","pageCount" FROM "DiscoveryCursor" WHERE "id" = 1`).bind()
    .first<{ cellIndex: number; pageToken: string | null; pageCount: number }>();
  const cell = await db.prepare(`SELECT "position","country","place","query" FROM "FinderCell" WHERE "position" >= ? AND ("country" = 'CA' OR ? = 1) ORDER BY "position" LIMIT 1`)
    .bind(cursor?.cellIndex ?? 0, config.usEnabled ? 1 : 0).first<{ position: number; country: "CA" | "US"; place: string; query: string }>();
  if (!cell) return { status: "grid_done", found: 0, added: 0 };
  const sameCell = cell.position === cursor?.cellIndex;
  const pageToken = sameCell ? cursor?.pageToken ?? null : null;
  const pagesRead = sameCell ? cursor?.pageCount ?? 0 : 0;
  if (!(await reserve(db, now.toISOString().slice(0, 7), config.placesMonthlyMax))) return { status: "month_cap", found: 0, added: 0 };

  let parsed: z.infer<typeof ResponseSchema>;
  try {
    const response = await fetchImpl(PLACES_URL, {
      method: "POST", signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/json", "x-goog-api-key": config.placesKey, "x-goog-fieldmask": FIELD_MASK },
      body: JSON.stringify({ textQuery: `${cell.query} in ${cell.place}`, regionCode: cell.country, languageCode: "en", pageSize: 20, ...(pageToken ? { pageToken } : {}) }),
    });
    if (!response.ok) {
      // A page token that has gone stale is rejected: start the cell again from its first page.
      if (response.status === 400 && pageToken) await db.prepare(`UPDATE "DiscoveryCursor" SET "pageToken" = NULL, "pageCount" = 0 WHERE "id" = 1`).bind().run();
      return { status: "error", found: 0, added: 0, detail: `Places answered ${response.status}` };
    }
    parsed = ResponseSchema.parse(await response.json());
  } catch (error) {
    return { status: "error", found: 0, added: 0, detail: error instanceof Error ? error.message.slice(0, 120) : "unknown" };
  }

  const candidates = new Map<string, { placeId: string; name: string; website: string }>();
  for (const place of parsed.places ?? []) {
    if (place.businessStatus && place.businessStatus !== "OPERATIONAL") continue;
    const domain = orgDomain(place.websiteUri ?? "");
    if (!domain || neverEmailDomain(domain) || candidates.has(domain)) continue;
    candidates.set(domain, { placeId: place.id, name: (place.displayName?.text ?? domain).slice(0, 200), website: `https://${new URL(place.websiteUri!).hostname}/` });
  }
  const known = await knownDomains(db, [...candidates.keys()]);
  const fresh = [...candidates].filter(([domain]) => !known.has(domain)).map(([domain, c]) => ({ domain, ...c }));
  const at = now.toISOString();
  if (fresh.length) {
    await db.prepare(`INSERT OR IGNORE INTO "FinderSite" ("domain","placeId","name","website","country","city","createdAt","updatedAt")
      SELECT json_extract(j.value,'$.domain'), json_extract(j.value,'$.placeId'), json_extract(j.value,'$.name'), json_extract(j.value,'$.website'), ?, ?, ?, ? FROM json_each(?) j`)
      .bind(cell.country, cell.place, at, at, JSON.stringify(fresh)).run();
  }
  const more = parsed.nextPageToken && pagesRead + 1 < PAGES_PER_CELL ? parsed.nextPageToken : null;
  await db.prepare(`UPDATE "DiscoveryCursor" SET "cellIndex" = ?, "pageToken" = ?, "pageCount" = ?, "updatedAt" = ? WHERE "id" = 1`)
    .bind(more ? cell.position : cell.position + 1, more, more ? pagesRead + 1 : 0, at).run();
  await db.prepare(`INSERT INTO "DiscoveryRun" ("runId","trigger","startedAt","finishedAt","requests","found","added") VALUES (?,'SCHEDULE',?,?,1,?,?)`)
    .bind(runId, at, at, candidates.size, fresh.length).run();
  return { status: "searched", found: candidates.size, added: fresh.length };
}
