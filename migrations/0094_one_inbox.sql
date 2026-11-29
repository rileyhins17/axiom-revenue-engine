-- One Inbox: a read-only copy of company mail, so both founders can see every conversation in one
-- place (src/lib/inbox). Nothing here changes any mailbox. Additive only.

CREATE TABLE "InboxMailbox" (
  "address" TEXT NOT NULL PRIMARY KEY CHECK ("address" = lower("address")),
  -- The sending inbox whose login reads it (its own address, or the inbox it forwards to).
  "readThrough" TEXT NOT NULL,
  "enabled" INTEGER NOT NULL DEFAULT 0 CHECK ("enabled" IN (0, 1)),
  "lastSyncAt" TEXT,
  "lastError" TEXT
);

-- Where each folder was last read. A changed UIDVALIDITY means the numbers start again.
CREATE TABLE "InboxFolder" (
  "mailbox" TEXT NOT NULL,
  "folder" TEXT NOT NULL,
  "uidValidity" INTEGER,
  "lastUid" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("mailbox", "folder")
);

CREATE TABLE "InboxThread" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "mailbox" TEXT NOT NULL,
  "subject" TEXT NOT NULL,
  "otherAddress" TEXT NOT NULL,
  "contactId" TEXT,
  "leadId" TEXT,
  "orgDomain" TEXT,
  "status" TEXT NOT NULL CHECK ("status" IN ('needs_answer', 'waiting', 'closed', 'auto', 'bounce', 'noise')),
  "owner" TEXT CHECK ("owner" IS NULL OR "owner" IN ('Riley', 'Aidan')),
  "lastMessageAt" TEXT NOT NULL
);
CREATE INDEX "InboxThread_status" ON "InboxThread" ("status", "lastMessageAt");

CREATE TABLE "InboxMessage" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "threadId" TEXT NOT NULL REFERENCES "InboxThread" ("id"),
  "mailbox" TEXT NOT NULL,
  "direction" TEXT NOT NULL CHECK ("direction" IN ('in', 'out')),
  "fromAddress" TEXT NOT NULL,
  "toAddresses" TEXT NOT NULL,
  "ccAddresses" TEXT NOT NULL,
  "date" TEXT NOT NULL,
  "messageId" TEXT NOT NULL,
  "inReplyTo" TEXT,
  "references" TEXT,
  "subject" TEXT NOT NULL,
  "body" TEXT NOT NULL CHECK (length("body") <= 51200),
  "kind" TEXT NOT NULL CHECK ("kind" IN ('person', 'auto', 'bounce', 'no_thanks', 'bulk')),
  UNIQUE ("mailbox", "messageId")
);
CREATE INDEX "InboxMessage_thread" ON "InboxMessage" ("threadId", "date");
CREATE INDEX "InboxMessage_messageId" ON "InboxMessage" ("messageId");
