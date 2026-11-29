/**
 * One Inbox, first part: copy new mail from a mailbox's Inbox and Spam into the database. Read-only
 * (EXAMINE and BODY.PEEK): nothing is moved, flagged, marked read or deleted. A few messages a run, to
 * stay inside a free Worker's query limit. Not scheduled yet.
 */
import { SHARED_MAIL_DOMAINS, domainOf } from "@/lib/fcc-campaign-sender";
import { addressesIn, headerValue, isAutomaticReply, messageIdsIn, plainText, replyQuote, senderAddress } from "@/lib/fcc-campaign-replies";
import { NO_THANKS } from "@/lib/outreach/outreach-replies";
import { imapDate, type ImapSession } from "@/lib/revenue-engine/imap-client";
import type { ProspectDb } from "@/lib/revenue-engine/engine-prospects-d1";

export const MESSAGES_PER_RUN = 8;
const FIRST_SYNC_DAYS = 14;
const BODY_LIMIT = 50_000;

export type Kind = "person" | "auto" | "bounce" | "no_thanks" | "bulk";
export type ThreadStatus = "needs_answer" | "waiting" | "closed" | "auto" | "bounce" | "noise";

/** Rules only. An AI lane for the unclear ones is a later step. */
export function classify(headers: string, body: string): Kind {
  const from = senderAddress(headerValue(headers, "from"));
  if (/^(mailer-daemon|postmaster)@/.test(from) || /report-type="?delivery-status/i.test(headerValue(headers, "content-type"))) return "bounce";
  if (isAutomaticReply(headers)) return "auto";
  if (headerValue(headers, "list-id") || /^(bulk|list|junk)$/i.test(headerValue(headers, "precedence"))) return "bulk";
  return NO_THANKS.test(replyQuote(headers, body, 2000)) ? "no_thanks" : "person";
}

export function statusFor(kind: Kind, direction: "in" | "out", related: boolean): ThreadStatus {
  // A bounce comes from a mail server, so it counts when it belongs to something we sent.
  if (!related) return "noise";
  if (direction === "out") return "waiting";
  if (kind === "bounce") return "bounce";
  if (kind === "auto") return "auto";
  if (kind === "no_thanks") return "closed";
  return kind === "bulk" ? "noise" : "needs_answer";
}

/** "=?UTF-8?B?...?=" and "=?UTF-8?Q?...?=" in a header. */
export function decodeWords(value: string) {
  return value.replace(/\?=\s+=\?/g, "?==?").replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (whole, charset: string, how: string, text: string) => {
    try {
      const binary = how.toLowerCase() === "b" ? atob(text)
        : text.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_hit, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      return new TextDecoder(charset).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
    } catch {
      return whole;
    }
  });
}

export type SyncResult = { mailbox: string; added: number; skipped: number };

type Related = { threadId: string | null; contactId: string | null; related: boolean };

/** Which conversation a message belongs to, and whether it has anything to do with us. */
async function relate(db: ProspectDb, mailbox: string, other: string, refs: string[]): Promise<Related> {
  const threaded = refs.length
    ? await db.prepare(`SELECT t."id", t."contactId", t."status" FROM "InboxMessage" m JOIN "InboxThread" t ON t."id" = m."threadId"
        WHERE m."mailbox" = ? AND m."messageId" IN (SELECT value FROM json_each(?)) LIMIT 1`).bind(mailbox, JSON.stringify(refs)).first<{ id: string; contactId: string | null; status: string }>()
    : null;
  const domain = domainOf(other);
  const shared = SHARED_MAIL_DOMAINS.has(domain);
  const contact = await db.prepare(`SELECT "id" FROM "OutreachContact" WHERE "firstSentAt" IS NOT NULL AND ("email" = ? OR (? = 0 AND substr("email", instr("email", '@') + 1) = ?))
      ORDER BY "email" = ? DESC LIMIT 1`).bind(other, shared ? 1 : 0, domain, other).first<{ id: string }>();
  // The engine's own emails carry these Message-ID prefixes, so an answer to one is ours wherever it comes from.
  const toEngine = refs.some((id) => /^<(ax|fcc)-/.test(id));
  const related = Boolean(contact) || toEngine || Boolean(threaded && threaded.status !== "noise");
  return { threadId: threaded?.id ?? null, contactId: contact?.id ?? threaded?.contactId ?? null, related };
}

export async function syncMailbox(db: ProspectDb, session: ImapSession, mailbox: string, options: { now: Date; newId: () => string; ours: string[]; limit?: number }): Promise<SyncResult> {
  const ours = new Set(options.ours.map((address) => address.toLowerCase()));
  const boxes = await session.listMailboxes();
  const junk = boxes.find((box) => box.flags.some((flag) => flag.toLowerCase() === "\\junk"))?.name;
  let left = options.limit ?? MESSAGES_PER_RUN;
  let added = 0;
  let skipped = 0;
  for (const folder of ["INBOX", junk].filter((name): name is string => Boolean(name))) {
    if (left <= 0) break;
    const opened = await session.examine(folder);
    const validity = opened?.uidValidity ?? null;
    const saved = await db.prepare(`SELECT "uidValidity","lastUid" FROM "InboxFolder" WHERE "mailbox" = ? AND "folder" = ?`).bind(mailbox, folder)
      .first<{ uidValidity: number | null; lastUid: number }>();
    const fresh = !saved || saved.uidValidity !== validity;
    const after = fresh ? 0 : saved.lastUid;
    const since = imapDate(new Date(options.now.getTime() - FIRST_SYNC_DAYS * 86_400_000).toISOString());
    // "n:*" always returns the newest message, even an old one, so the numbers are filtered again.
    const uids = (await session.uidSearch(after ? `UID ${after + 1}:*` : `SINCE ${since}`)).filter((uid) => uid > after).sort((a, b) => a - b).slice(0, left);
    if (!uids.length) continue;
    left -= uids.length;
    const fetched = await session.uidFetch(uids, `BODY.PEEK[HEADER] BODY.PEEK[TEXT]<0.${BODY_LIMIT}>`);
    for (const message of fetched.sort((a, b) => a.uid - b.uid)) {
      const headers = message.sections.HEADER ?? "";
      const raw = message.sections.TEXT ?? "";
      const from = senderAddress(headerValue(headers, "from"));
      const to = addressesIn(headerValue(headers, "to"));
      const cc = addressesIn(headerValue(headers, "cc"));
      const direction = ours.has(from) ? "out" as const : "in" as const;
      const other = (direction === "out" ? to[0] : from) ?? "";
      const messageId = messageIdsIn(headerValue(headers, "message-id"))[0] ?? `<${folder}.${validity}.${message.uid}@no-id>`;
      if (!other || await db.prepare(`SELECT 1 AS hit FROM "InboxMessage" WHERE "mailbox" = ? AND "messageId" = ?`).bind(mailbox, messageId).first()) { skipped += 1; continue; }
      const inReplyTo = messageIdsIn(headerValue(headers, "in-reply-to"));
      const references = messageIdsIn(headerValue(headers, "references"));
      const kind = classify(headers, raw);
      // A bounce names the email it is about in its body, not in its headers.
      const refs = [...new Set([...inReplyTo, ...references, ...(kind === "bounce" ? messageIdsIn(raw).slice(0, 20) : [])])];
      const link = await relate(db, mailbox, other, refs);
      const sent = new Date(headerValue(headers, "date"));
      const date = (Number.isNaN(sent.getTime()) || sent > options.now ? options.now : sent).toISOString();
      const subject = decodeWords(headerValue(headers, "subject")).slice(0, 300);
      const status = statusFor(kind, direction, link.related);
      const threadId = link.threadId ?? `t-${options.newId()}`;
      if (!link.threadId) {
        await db.prepare(`INSERT INTO "InboxThread" ("id","mailbox","subject","otherAddress","contactId","orgDomain","status","lastMessageAt") VALUES (?,?,?,?,?,?,?,?)`)
          .bind(threadId, mailbox, subject, other, link.contactId, domainOf(other), status, date).run();
      } else {
        // An older message never changes where a thread stands, and a machine's reply never hides a person waiting.
        await db.prepare(`UPDATE "InboxThread" SET "status" = CASE WHEN "status" = 'needs_answer' AND ? IN ('auto','bounce','noise') THEN "status" ELSE ? END,
            "lastMessageAt" = ?, "contactId" = COALESCE("contactId", ?) WHERE "id" = ? AND "lastMessageAt" <= ?`)
          .bind(status, status, date, link.contactId, threadId, date).run();
      }
      const body = plainText(headerValue(headers, "content-type") || "text/plain", headerValue(headers, "content-transfer-encoding"), raw).slice(0, BODY_LIMIT);
      await db.prepare(`INSERT OR IGNORE INTO "InboxMessage" ("id","threadId","mailbox","direction","fromAddress","toAddresses","ccAddresses","date","messageId","inReplyTo","references","subject","body","kind")
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(`m-${options.newId()}`, threadId, mailbox, direction, from, to.join(", "), cc.join(", "), date, messageId,
        inReplyTo[0] ?? null, references.join(" ") || null, subject, body, kind).run();
      added += 1;
    }
    // Saved after the messages: a run that fails part way reads them again, and none is stored twice.
    await db.prepare(`INSERT INTO "InboxFolder" ("mailbox","folder","uidValidity","lastUid") VALUES (?,?,?,?)
        ON CONFLICT("mailbox","folder") DO UPDATE SET "uidValidity" = excluded."uidValidity", "lastUid" = excluded."lastUid"`)
      .bind(mailbox, folder, validity, uids.at(-1)!).run();
  }
  await db.prepare(`UPDATE "InboxMailbox" SET "lastSyncAt" = ?, "lastError" = NULL WHERE "address" = ?`).bind(options.now.toISOString(), mailbox).run();
  return { mailbox, added, skipped };
}

/** The list both founders see: one status, newest first. */
export async function listThreads(db: ProspectDb, status: ThreadStatus, limit = 100) {
  const { results } = await db.prepare(`SELECT "id","mailbox","subject","otherAddress","contactId","status","owner","lastMessageAt" FROM "InboxThread"
      WHERE "status" = ? ORDER BY "lastMessageAt" DESC LIMIT ?`).bind(status, Math.min(limit, 500))
    .all<{ id: string; mailbox: string; subject: string; otherAddress: string; contactId: string | null; status: ThreadStatus; owner: string | null; lastMessageAt: string }>();
  return results;
}
