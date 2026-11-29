/**
 * Turns a list of places into the finder's search grid (SQL for `wrangler d1 execute --file`).
 * Input: one place per line as "CA,Guelph, ON" or "US,Austin, TX".
 *   npx tsx scripts/finder-cells.ts outreach/finder-places.txt > outreach/finder-cells.sql
 * Re-running adds only new places, after the ones already there. Web design is left out on purpose.
 *
 * With --seen, the input is one domain or address per line, already emailed outside the engine:
 *   npx tsx scripts/finder-cells.ts --seen outreach/emailed-domains.txt > outreach/finder-seen.sql
 */
import { readFileSync } from "node:fs";

import { orgDomain } from "../src/lib/finder/finder-domains";

export const QUERIES = ["marketing agency", "branding agency", "advertising agency", "public relations firm", "social media marketing agency", "content marketing agency"];

export function cellsSql(list: string) {
  const text = (value: string) => `'${value.replace(/'/g, "''")}'`;
  const places = list.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#")).map((line) => {
    const comma = line.indexOf(",");
    const country = line.slice(0, comma).trim().toUpperCase();
    const place = line.slice(comma + 1).trim();
    if (comma < 0 || !["CA", "US"].includes(country) || place.length < 2) throw new Error(`Can't read the line "${line}"`);
    return { country, place };
  });
  // Every place gets the first phrase before any gets the second.
  return QUERIES.flatMap((query) => places.map(({ country, place }) =>
    `INSERT OR IGNORE INTO "FinderCell" ("position","country","place","query") VALUES ((SELECT COALESCE(MAX("position"), -1) + 1 FROM "FinderCell"), ${text(country)}, ${text(place)}, ${text(query)});`)).join("\n") + "\n";
}

export function seenSql(list: string, source: string, at: string) {
  const domains = [...new Set(list.split(/\r?\n/).map((line) => orgDomain(line)).filter(Boolean))];
  return domains.map((domain) => `INSERT OR IGNORE INTO "AgencySeen" ("domain","source","firstSeenAt") VALUES ('${domain}', '${source}', '${at}');`).join("\n") + "\n";
}

const [first, second] = process.argv.slice(2);
if (first === "--seen" && second) process.stdout.write(seenSql(readFileSync(second, "utf8"), "emailed before the finder", new Date().toISOString()));
else if (first) process.stdout.write(cellsSql(readFileSync(first, "utf8")));
