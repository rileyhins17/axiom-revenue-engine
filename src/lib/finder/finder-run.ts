/**
 * One finder step: load the day's batch if it is due, search for more sites if the queue is low, then
 * read and judge a few. Small on purpose: a free Worker allows 50 outside requests and 50 database
 * queries per run. Nothing here sends or approves anything.
 */
import type { FinderConfig, FinderEnv } from "@/lib/finder/finder-config";
import { finderConfig } from "@/lib/finder/finder-config";
import { FREE_MAIL, orgDomain } from "@/lib/finder/finder-domains";
import { deepseekLane, geminiLane, judge, LaneBusy, prompt, type AiLane } from "@/lib/finder/finder-judge";
import { loadDaily, type LoadOutcome } from "@/lib/finder/finder-load";
import { discover, type DiscoverResult } from "@/lib/finder/finder-places";
import { prefilter, readSite, type FinderFetch } from "@/lib/finder/finder-site";
import { checkMailServers } from "@/lib/outreach/outreach-mail-servers";
import type { ProspectDb } from "@/lib/revenue-engine/engine-prospects-d1";

export const SITES_PER_RUN = 3;
const QUEUE_LOW = 20;
const MAX_ATTEMPTS = 3;

/** A paid or free address checker. None is set up yet: choosing one is a spending decision. */
export type AddressChecker = (email: string) => Promise<"ok" | "catch_all" | "bad" | "unknown">;

export type FinderDeps = { fetch: FinderFetch; now: Date; newId: () => string; checkAddress?: AddressChecker };
export type FinderStep =
  | { status: "off" }
  | { status: "ran"; dryRun: boolean; loads: LoadOutcome[]; search: DiscoverResult | null; checked: number; passed: number; stop: string | null };

type SiteRow = { domain: string; name: string; website: string; country: "CA" | "US"; attempts: number };

async function takeAiRequest(db: ProspectDb, day: string, lane: string, max: number) {
  await db.prepare(`INSERT OR IGNORE INTO "FinderAiUsage" ("day","lane","requests") VALUES (?,?,0)`).bind(day, lane).run();
  return Boolean(await db.prepare(`UPDATE "FinderAiUsage" SET "requests" = "requests" + 1 WHERE "day" = ? AND "lane" = ? AND "requests" < ? RETURNING "requests"`).bind(day, lane, max).first());
}

/** The free lane first; the paid lane only when it was switched on. Null when no lane can answer now. */
async function askAi(db: ProspectDb, config: FinderConfig, deps: FinderDeps, question: string): Promise<{ lane: string; answer: unknown } | null> {
  const lanes: Array<{ lane: AiLane; max: number }> = [];
  if (config.gemini) lanes.push({ lane: geminiLane(config.gemini.key, config.gemini.model, deps.fetch), max: config.gemini.dailyMax });
  if (config.paidAi) lanes.push({ lane: deepseekLane(config.paidAi.key, config.paidAi.model, deps.fetch), max: 5000 });
  for (const { lane, max } of lanes) {
    if (!(await takeAiRequest(db, deps.now.toISOString().slice(0, 10), lane.name, max))) continue;
    try {
      return { lane: lane.name, answer: await lane.ask(question) };
    } catch (error) {
      if (error instanceof LaneBusy) continue;
      // An answer that isn't JSON is judged (and held) like any other unreadable answer.
      if (error instanceof SyntaxError) return { lane: lane.name, answer: null };
      continue;
    }
  }
  return null;
}

async function finish(db: ProspectDb, domain: string, now: Date, values: Record<string, string | number | null>) {
  const columns = Object.keys(values);
  await db.prepare(`UPDATE "FinderSite" SET ${columns.map((column) => `"${column}" = ?`).join(", ")}, "updatedAt" = ? WHERE "domain" = ?`)
    .bind(...columns.map((column) => values[column]), now.toISOString(), domain).run();
}

/** Reads and judges one queued site. "wait" means it stays queued and this run stops asking the AI. */
export async function checkSite(db: ProspectDb, config: FinderConfig, deps: FinderDeps, row: SiteRow): Promise<"passed" | "held" | "skipped" | "retry" | "wait"> {
  const retry = async (reason: string) => {
    const attempts = row.attempts + 1;
    await finish(db, row.domain, deps.now, { attempts, reason, status: attempts >= MAX_ATTEMPTS ? "skipped" : "queued" });
    return attempts >= MAX_ATTEMPTS ? "skipped" as const : "retry" as const;
  };
  const site = await readSite(row.website, deps.fetch, deps.now);
  if (!site) return retry("The site couldn't be read");
  const ruledOut = prefilter(site, row.country);
  if (ruledOut) {
    await finish(db, row.domain, deps.now, { status: "skipped", reason: ruledOut, fetchedAt: site.fetchedAt });
    return "skipped";
  }
  const asked = await askAi(db, config, deps, prompt(row.name, site));
  if (!asked) return "wait";
  const verdict = judge(asked.answer, site, { allowGeneric: config.allowGeneric });
  if (!verdict.pass) {
    await finish(db, row.domain, deps.now, { status: "held", reason: verdict.reason, grade: verdict.grade, aiLane: asked.lane, fetchedAt: site.fetchedAt });
    return "held";
  }
  const hold = async (reason: string) => {
    await finish(db, row.domain, deps.now, { status: "held", reason, grade: verdict.grade, email: verdict.email, aiLane: asked.lane, fetchedAt: site.fetchedAt });
    return "held" as const;
  };
  // A free-mail address, or one on another domain, may already have been emailed under a different site.
  const already = await db.prepare(`SELECT 1 AS hit FROM "OutreachContact" WHERE "email" = ? UNION SELECT 1 FROM "EngineEmailSuppression" WHERE "email" = ?
      UNION SELECT 1 FROM "FinderSite" WHERE "email" = ? AND "domain" <> ? LIMIT 1`).bind(verdict.email, verdict.email, verdict.email, row.domain).first();
  if (already) return hold("This address is already known");
  const mailDomain = orgDomain(verdict.email);
  if (!FREE_MAIL.has(mailDomain)) {
    const host = verdict.email.slice(verdict.email.indexOf("@") + 1);
    const mail = await checkMailServers([host], { fetch: deps.fetch, tries: 2 });
    if (mail.unreadable.length) return retry("The mail server couldn't be looked up");
    const problem = mail.noMailServer.get(host);
    if (problem) return hold(`${host} ${problem}`);
  }
  let addressCheck: "ok" | "catch_all" | "unverified" = "unverified";
  if (deps.checkAddress) {
    const result = await deps.checkAddress(verdict.email);
    if (result === "unknown") return retry("The address checker couldn't answer");
    if (result === "bad") return hold("The address checker says it would bounce");
    addressCheck = result;
  }
  await finish(db, row.domain, deps.now, {
    status: "passed", reason: null, grade: verdict.grade, agencyType: verdict.agencyType, ownerName: verdict.ownerName, ownerRole: verdict.ownerRole,
    email: verdict.email, emailKind: verdict.emailKind, emailSourceUrl: verdict.emailSourceUrl, observation: verdict.observation, evidence: verdict.evidence,
    evidenceUrl: verdict.evidenceUrl, addressCheck, aiLane: asked.lane, fetchedAt: site.fetchedAt,
  });
  return "passed";
}

export async function runFinderStep(db: ProspectDb, env: FinderEnv, deps: FinderDeps): Promise<FinderStep> {
  const config = finderConfig(env);
  if (!config.enabled) return { status: "off" };
  const done = (loads: LoadOutcome[], search: DiscoverResult | null, checked: number, passed: number, stop: string | null): FinderStep =>
    ({ status: "ran", dryRun: config.dryRun, loads, search, checked, passed, stop });

  // A dry run loads nothing.
  const loads = config.dryRun ? [] : await loadDaily(db, config, deps);
  // The loading run does nothing else, to stay inside the run's query limit.
  if (loads.some((load) => load.rows > 0)) return done(loads, null, 0, 0, "loaded");

  const counts = await db.prepare(`SELECT SUM("status" = 'queued') AS queued, SUM("status" <> 'queued') AS checked, SUM("status" = 'passed') AS passed FROM "FinderSite"`)
    .bind().first<{ queued: number | null; checked: number | null; passed: number | null }>();
  const dryLeft = config.dryRun ? config.dryRunSites - (counts?.checked ?? 0) : Number.POSITIVE_INFINITY;
  if (dryLeft <= 0) return done(loads, null, 0, 0, "dry run complete");
  // Enough found and waiting to fill the buffer: stop searching and reading.
  if ((counts?.passed ?? 0) >= config.batchRows * config.bufferDays) return done(loads, null, 0, 0, "buffer full");
  // Without an AI nothing can be judged, so no search requests are spent filling a queue.
  if (!config.gemini && !config.paidAi) return done(loads, null, 0, 0, "no AI key");

  let search: DiscoverResult | null = null;
  if ((counts?.queued ?? 0) < QUEUE_LOW) search = await discover(db, config, deps.fetch, deps.now, deps.newId());
  const { results } = await db.prepare(`SELECT "domain","name","website","country","attempts" FROM "FinderSite" WHERE "status" = 'queued' ORDER BY "attempts", "createdAt", "domain" LIMIT ?`)
    .bind(Math.min(SITES_PER_RUN, dryLeft)).all<SiteRow>();
  let checked = 0;
  let passed = 0;
  for (const row of results) {
    const outcome = await checkSite(db, config, deps, row);
    if (outcome === "wait") return done(loads, search, checked, passed, "no AI lane could answer");
    checked += 1;
    if (outcome === "passed") passed += 1;
  }
  return done(loads, search, checked, passed, null);
}
