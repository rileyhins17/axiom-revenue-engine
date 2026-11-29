import assert from "node:assert/strict";
import test from "node:test";

import Database from "better-sqlite3";

import { classify, decodeWords, listThreads, syncMailbox } from "@/lib/inbox/inbox-sync";
import type { ImapSession } from "@/lib/revenue-engine/imap-client";
import type { ProspectDb } from "@/lib/revenue-engine/engine-prospects-d1";
import { applyEngineSchema } from "@/lib/revenue-engine/test-support/engine-schema";

// Every address and message is invented.
const NOW = new Date("2026-12-02T14:00:00Z");
const OURS = "founder@ours.example";

function database() {
  const raw = new Database(":memory:");
  applyEngineSchema(raw);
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
  return { raw, db };
}

const mail = (uid: number, from: string, extra: string[] = [], text = "Sounds good, what would it cost?") => ({
  uid,
  sections: {
    HEADER: [`From: ${from}`, `To: ${OURS}`, "Subject: Re: your studio", "Date: Tue, 1 Dec 2026 10:00:00 -0500", `Message-ID: <${uid}@their.example>`, ...extra, "", ""].join("\r\n"),
    TEXT: text,
  },
});

function mailbox(folders: Record<string, ReturnType<typeof mail>[]>, uidValidity = 1) {
  const commands: string[] = [];
  let open = "";
  const session: ImapSession = {
    listMailboxes: async () => [{ name: "INBOX", flags: [] }, { name: "Spam", flags: ["\\Junk"] }],
    examine: async (name) => { commands.push(`EXAMINE ${name}`); open = name; return { uidValidity }; },
    search: async () => [],
    // Like a real server, "n:*" returns the newest message even when it is older than n.
    uidSearch: async (criteria) => {
      const uids = (folders[open] ?? []).map((m) => m.uid);
      const from = Number(/UID (\d+):/.exec(criteria)?.[1] ?? 0);
      const hits = uids.filter((uid) => uid >= from);
      return hits.length ? hits : uids.slice(-1);
    },
    uidFetch: async (uids, items) => { commands.push(items); return (folders[open] ?? []).filter((m) => uids.includes(m.uid)); },
    close: async () => undefined,
  };
  return { session, commands };
}

let ids = 0;
const options = { now: NOW, newId: () => `${++ids}`, ours: [OURS] };

test("mail is sorted by what it is", () => {
  assert.equal(classify("From: Mail <mailer-daemon@x.example>", ""), "bounce");
  assert.equal(classify("From: a@x.example\r\nAuto-Submitted: auto-replied", ""), "auto");
  assert.equal(classify("From: a@x.example\r\nList-Id: <news.x.example>", ""), "bulk");
  assert.equal(classify("From: a@x.example", "No thanks, please remove us."), "no_thanks");
  assert.equal(classify("From: a@x.example", "Yes please.\r\n> reply no thanks to stop"), "person");
  assert.equal(decodeWords("=?UTF-8?B?Q2Fmw6k=?= =?UTF-8?Q?_menu?="), "Café menu");
});

test("a reply to our email needs an answer, strangers are noise, and nothing is stored twice", async () => {
  const { raw, db } = database();
  const folders = {
    INBOX: [mail(1, "Sam <sam@studio.example>", ["In-Reply-To: <ax-123@ours.example>"]), mail(2, "news@shop.example")],
    Spam: [mail(3, "other@elsewhere.example", ["References: <ax-9@ours.example>"])],
  };
  const first = mailbox(folders);
  assert.deepEqual(await syncMailbox(db, first.session, OURS, options), { mailbox: OURS, added: 3, skipped: 0 });
  assert.equal((await listThreads(db, "needs_answer")).length, 2);
  assert.deepEqual((await listThreads(db, "noise")).map((t) => t.otherAddress), ["news@shop.example"]);
  // Read-only: only EXAMINE and BODY.PEEK are ever used.
  assert.ok(first.commands.every((c) => c.startsWith("EXAMINE ") || c.split(" ").every((part) => part.startsWith("BODY.PEEK["))));
  assert.deepEqual(await syncMailbox(db, mailbox(folders).session, OURS, options), { mailbox: OURS, added: 0, skipped: 0 });
  // The server renumbering the folder reads it again without copying anything twice.
  assert.deepEqual(await syncMailbox(db, mailbox(folders, 2).session, OURS, options), { mailbox: OURS, added: 0, skipped: 3 });
  assert.equal((raw.prepare(`SELECT COUNT(*) AS n FROM "InboxMessage"`).get() as { n: number }).n, 3);
});

test("an automatic reply stays in its thread and never hides a person waiting", async () => {
  const { db } = database();
  const folders = { INBOX: [
    mail(1, "sam@studio.example", ["In-Reply-To: <ax-1@ours.example>"]),
    mail(2, "sam@studio.example", ["In-Reply-To: <1@their.example>", "Auto-Submitted: auto-replied"], "I am away."),
  ] };
  await syncMailbox(db, mailbox(folders).session, OURS, options);
  assert.equal((await listThreads(db, "needs_answer")).length, 1);
  assert.equal((await listThreads(db, "auto")).length, 0);
});

test("a run reads only as many messages as its limit, and carries on next time", async () => {
  const { db } = database();
  const folders = { INBOX: Array.from({ length: 5 }, (_, i) => mail(i + 1, `p${i}@x.example`)) };
  assert.equal((await syncMailbox(db, mailbox(folders).session, OURS, { ...options, limit: 3 })).added, 3);
  assert.equal((await syncMailbox(db, mailbox(folders).session, OURS, { ...options, limit: 3 })).added, 2);
});
