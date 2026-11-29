import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import Database from "better-sqlite3";

import { finderConfig, type FinderEnv } from "@/lib/finder/finder-config";
import { orgDomain } from "@/lib/finder/finder-domains";
import { addressKind, judge } from "@/lib/finder/finder-judge";
import { finderStats, pickBatch, type PassedRow } from "@/lib/finder/finder-load";
import { runFinderStep } from "@/lib/finder/finder-run";
import { emailsIn, pageText, prefilter, readSite, type FinderFetch, type SiteRead } from "@/lib/finder/finder-site";
import { parseStepText, wordsVersion } from "@/lib/outreach/outreach-words";
import type { ProspectDb } from "@/lib/revenue-engine/engine-prospects-d1";
import { applyEngineSchema } from "@/lib/revenue-engine/test-support/engine-schema";

import { cellsSql, seenSql } from "../../../scripts/finder-cells";

// Wed Dec 2, 2026, 9:00 am Toronto. Every fixture is invented.
const NOW = new Date("2026-12-02T14:00:00Z");

function database() {
  const raw = new Database(":memory:");
  applyEngineSchema(raw);
  raw.exec(readFileSync(new URL("../../../migrations/0037_kv_store.sql", import.meta.url), "utf8"));
  const db: ProspectDb = {
    prepare(sql) {
      const statement = raw.prepare(sql);
      return { bind: (...values: unknown[]) => ({
        all: async <T,>() => ({ results: statement.all(...values) as T[] }),
        first: async <T,>() => (statement.get(...values) as T | undefined) ?? null,
        run: async () => statement.run(...values),
      }) };
    },
  };
  raw.exec(cellsSql("CA,Guelph, ON\nUS,Austin, TX"));
  return { raw, db };
}

const HOME = `<html><head><title>Maple Fox | Brand and marketing studio</title></head><body>
<a href="/contact">Contact</a><a href="/about/">About</a><a href="https://elsewhere.example/contact">x</a>
<p>We named and branded 40 craft breweries across Ontario.</p></body></html>`;
const ABOUT = `<p>Dana Reyes, founder, leads strategy.</p>`;
const CONTACT = `<a href="mailto:dana@maplefox.example">Write to Dana</a> or info [at] maplefox [dot] example`;

const answer = {
  is_agency: true, agency_type: "brand", builds_sites_in_house: "no", owner_name: "Dana Reyes", owner_role: "Founder", best_email: "dana@maplefox.example",
  observation: "You have named and branded 40 Ontario craft breweries.", observation_evidence: "branded 40 craft breweries across Ontario",
};

type Call = { url: string; init?: RequestInit };
function fakeWeb(options: { ai?: unknown; aiStatus?: number } = {}) {
  const calls: Call[] = [];
  const page = (url: string, html: string) => {
    const response = new Response(html, { headers: { "content-type": "text/html" } });
    Object.defineProperty(response, "url", { value: url });
    return response;
  };
  const fetch: FinderFetch = async (url, init) => {
    calls.push({ url, init });
    if (url.startsWith("https://places.googleapis.com/")) {
      return Response.json({ places: [
        { id: "p1", displayName: { text: "Maple Fox" }, websiteUri: "https://www.maplefox.example/?utm=1" },
        { id: "p2", displayName: { text: "Old Client" }, websiteUri: "https://emailed.example/" },
        { id: "p3", displayName: { text: "A directory" }, websiteUri: "https://clutch.co/profile/x" },
      ] });
    }
    if (url.startsWith("https://generativelanguage.googleapis.com/")) {
      if (options.aiStatus) return new Response("busy", { status: options.aiStatus });
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(options.ai ?? answer) }] } }] });
    }
    if (url.startsWith("https://cloudflare-dns.com/")) return Response.json({ Status: 0, Answer: [{ type: 15, data: "10 mx.maplefox.example." }] });
    const path = new URL(url).pathname;
    return page(url, path === "/" ? HOME : path.startsWith("/about") ? ABOUT : CONTACT);
  };
  return { fetch, calls };
}

const ON: FinderEnv = { FINDER_ENABLED: "true", GOOGLE_PLACES_API_KEY: "test-places", GEMINI_API_KEY: "test-gemini", FCC_MAILING_ADDRESS: "1 Example St, Guelph, ON" };
let ids = 0;
const deps = (fetch: FinderFetch) => ({ fetch, now: NOW, newId: () => `id-${++ids}` });

function addCampaign(raw: Database.Database) {
  raw.prepare(`INSERT INTO "AgencySeen" ("domain","source","firstSeenAt") VALUES ('emailed.example','test','2026-11-18')`).run();
  const words = { steps: [parseStepText("Subject: {studio}\n\nHi {first_name},\n\n{observation}\n\n{sender_name}", 1), parseStepText("Hi {first_name}, checking in.\n\n{sender_first_name}", 2)] };
  const columns = raw.prepare(`SELECT * FROM "OutreachCampaign" WHERE "key" = 'us-cities'`).get() as Record<string, unknown>;
  const row: Record<string, unknown> = { ...columns, key: "agencies-ca", name: "Agencies CA", state: "paused", wordsJson: JSON.stringify(words), wordsVersion: wordsVersion(words), rulesJson: JSON.stringify({ noLinksInFirst: true }) };
  const names = Object.keys(row);
  raw.prepare(`INSERT INTO "OutreachCampaign" (${names.map((n) => `"${n}"`).join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...names.map((n) => row[n]));
}

const siteRead = async () => (await readSite("https://maplefox.example/", fakeWeb().fetch, NOW)) as SiteRead;

test("settings default to off, dry run, free, Canada only, personal addresses only", () => {
  const config = finderConfig({ DEEPSEEK_API_KEY: "k", FINDER_DEEPSEEK_MODEL: "m" });
  assert.equal(config.enabled, false);
  assert.equal(config.dryRun, true);
  assert.equal(config.usEnabled, false);
  assert.equal(config.allowGeneric, false);
  assert.equal(config.allowUnverified, false);
  assert.equal(config.paidAi, null);
  assert.equal(config.placesMonthlyMax, 1000);
  assert.equal(finderConfig({ FINDER_DRY_RUN: "no" }).dryRun, true);
});

test("a domain is the business, whatever the address looks like", () => {
  assert.equal(orgDomain("https://www.Studio.on.ca/work"), "studio.on.ca");
  assert.equal(orgDomain("hello@mail.studio.com"), "studio.com");
  assert.equal(orgDomain("https://fox.wixsite.com/studio"), "fox.wixsite.com");
  assert.equal(orgDomain("http://127.0.0.1/"), "");
});

test("a site's addresses are kept with the page they were printed on", async () => {
  const site = await siteRead();
  assert.deepEqual(site.emails.map((e) => [e.email, new URL(e.url).pathname]), [["dana@maplefox.example", "/contact"], ["info@maplefox.example", "/contact"]]);
  assert.equal(site.pages.length, 3);
  assert.deepEqual(emailsIn("", "ask vendor@other.example or logo@2x.png", "maplefox.example"), []);
  assert.equal(pageText("<script>x()</script><p>A &amp; B</p>"), "A & B");
  assert.equal(prefilter(site, "CA"), null);
  assert.match(prefilter({ ...site, noSolicitation: true }, "CA")!, /unsolicited/);
  assert.match(prefilter({ ...site, title: "Web Design in Guelph", description: "" }, "CA")!, /main service/);
});

test("the code checks every claim and works out the grade itself", async () => {
  const site = await siteRead();
  const strict = { allowGeneric: false };
  const good = judge(answer, site, strict);
  assert.ok(good.pass && good.grade === "A" && good.email === "dana@maplefox.example" && good.emailKind === "personal");
  assert.ok((judge({ ...answer, builds_sites_in_house: "unclear" }, site, strict) as { grade: string }).grade === "B");
  const reason = (changes: object, options = strict, where = site) => {
    const verdict = judge({ ...answer, ...changes }, where, options);
    return verdict.pass ? "passed" : verdict.reason;
  };
  assert.match(reason({ builds_sites_in_house: "yes" }), /Builds websites/);
  assert.match(reason({ agency_type: "web_design" }), /Builds websites/);
  assert.match(reason({ owner_name: "Sam Okafor" }), /isn't on the site/);
  assert.match(reason({ owner_name: null }), /No owner/);
  assert.match(reason({ observation_evidence: "won an international design award" }), /aren't on the site/);
  assert.match(reason({ best_email: "ceo@maplefox.example" }), /isn't on the site/);
  assert.match(reason({ observation: "Loved the work on maplefox.com this year." }), /web address/);
  const generalOnly = { ...site, emails: site.emails.filter((e) => e.email.startsWith("info")) };
  assert.match(reason({ best_email: null }, strict, generalOnly), /general address/);
  assert.equal(reason({ best_email: null }, { allowGeneric: true }, generalOnly), "passed");
  assert.equal(addressKind("dreyes@x.com", "Dana Reyes"), "personal");
  assert.equal(addressKind("sam@x.com", "Dana Reyes"), "someone-else");
});

test("switched off, the finder reads and writes nothing", async () => {
  const web = fakeWeb();
  const db: ProspectDb = { prepare: () => { throw new Error("no database reads while off"); } };
  assert.deepEqual(await runFinderStep(db, {}, deps(web.fetch)), { status: "off" });
  assert.equal(web.calls.length, 0);
});

test("a dry run finds, reads and grades, skips known domains and loads nothing", async () => {
  const { raw, db } = database();
  addCampaign(raw);
  const web = fakeWeb();
  const step = await runFinderStep(db, ON, deps(web.fetch));
  assert.ok(step.status === "ran" && step.dryRun);
  assert.deepEqual(step.search, { status: "searched", found: 2, added: 1 });
  assert.equal(step.passed, 1);
  const row = raw.prepare(`SELECT * FROM "FinderSite"`).get() as Record<string, string>;
  assert.equal(row.status, "passed");
  assert.equal(row.addressCheck, "unverified");
  assert.match(row.emailSourceUrl!, /\/contact$/);
  assert.equal(row.fetchedAt, NOW.toISOString());
  assert.equal((raw.prepare(`SELECT COUNT(*) AS n FROM "OutreachBatch"`).get() as { n: number }).n, 0);
  const stats = await finderStats(db, "2026-12");
  assert.equal(stats.placesRequests, 1);
  assert.deepEqual(stats.ai, [{ lane: "gemini", requests: 1 }]);
});

test("live loading saves a waiting batch, never approves, and only once a day", async () => {
  const { raw, db } = database();
  addCampaign(raw);
  const web = fakeWeb();
  const env = { ...ON, FINDER_DRY_RUN: "false" };
  await runFinderStep(db, env, deps(web.fetch));
  // Unverified addresses are not loaded until a founder allows it or a checker is set up.
  const refused = await runFinderStep(db, env, deps(web.fetch));
  assert.ok(refused.status === "ran" && refused.loads[0]!.note === "nothing ready to load");
  const loaded = await runFinderStep(db, { ...env, FINDER_ALLOW_UNVERIFIED: "true" }, deps(web.fetch));
  assert.ok(loaded.status === "ran" && loaded.loads[0]!.rows === 1, JSON.stringify(loaded));
  const batch = raw.prepare(`SELECT "status","ready","loadedBy" FROM "OutreachBatch"`).get();
  assert.deepEqual(batch, { status: "waiting", ready: 1, loadedBy: "Agency Finder" });
  const again = await runFinderStep(db, { ...env, FINDER_ALLOW_UNVERIFIED: "true" }, deps(web.fetch));
  assert.ok(again.status === "ran" && again.loads.length === 0);
});

test("the month's search limit and the free AI allowance are never passed", async () => {
  const { raw, db } = database();
  const web = fakeWeb();
  const capped = await runFinderStep(db, { ...ON, PLACES_MONTHLY_MAX: "0" }, deps(web.fetch));
  assert.ok(capped.status === "ran" && capped.search?.status === "month_cap");
  assert.ok(!web.calls.some((c) => c.url.includes("places.googleapis")));
  const noAi = await runFinderStep(db, { ...ON, FINDER_GEMINI_DAILY_MAX: "0" }, deps(web.fetch));
  assert.ok(noAi.status === "ran" && noAi.stop === "no AI lane could answer");
  assert.ok(!web.calls.some((c) => c.url.includes("generativelanguage")));
  assert.equal((raw.prepare(`SELECT "status" FROM "FinderSite" WHERE "domain" = 'maplefox.example'`).get() as { status: string }).status, "queued");
});

test("a busy AI leaves the site queued, and the paid lane stays off", async () => {
  const { db } = database();
  const web = fakeWeb({ aiStatus: 429 });
  const step = await runFinderStep(db, { ...ON, DEEPSEEK_API_KEY: "k", FINDER_DEEPSEEK_MODEL: "m" }, deps(web.fetch));
  assert.ok(step.status === "ran" && step.stop === "no AI lane could answer");
  assert.ok(!web.calls.some((c) => c.url.includes("deepseek")));
});

test("the US is searched only when switched on", async () => {
  const { raw, db } = database();
  const web = fakeWeb();
  for (let i = 0; i < 8; i += 1) await runFinderStep(db, ON, deps(web.fetch));
  const places = web.calls.filter((c) => c.url.includes("places.googleapis")).map((c) => String(c.init?.body));
  assert.equal(places.length, 6);
  assert.ok(places.every((body) => body.includes("Guelph")));
  assert.equal((raw.prepare(`SELECT "requests" FROM "PlacesUsage" WHERE "month" = '2026-12'`).get() as { requests: number }).requests, 6);
});

test("catch-all addresses stay within 15% of a batch", () => {
  const row = (i: number, addressCheck: string) => ({ domain: `d${i}`, grade: "A", fetchedAt: String(i).padStart(3, "0"), addressCheck }) as PassedRow;
  const batch = pickBatch([...Array.from({ length: 17 }, (_, i) => row(i, "ok")), ...Array.from({ length: 20 }, (_, i) => row(100 + i, "catch_all"))], 100);
  assert.equal(batch.filter((r) => r.addressCheck === "catch_all").length, 3);
  assert.equal(batch.length, 20);
});

test("domains emailed before the finder are loaded once, one per business", () => {
  const { raw } = database();
  const sql = seenSql("hello@www.studio.example\nstudio.example\n\nbad line\n", "test", "2026-12-02");
  raw.exec(sql);
  raw.exec(sql);
  assert.deepEqual(raw.prepare(`SELECT "domain" FROM "AgencySeen"`).all(), [{ domain: "studio.example" }]);
});
