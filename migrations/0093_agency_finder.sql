-- Agency Finder: finds marketing, brand, PR and content agencies, reads their sites and prepares
-- batches for a founder to approve. Off until FINDER_ENABLED is "true" (src/lib/finder).
-- Additive only. Reuses PlacesUsage, DiscoveryCursor and DiscoveryRun from 0081.

-- The search grid: one town or city with one phrase, searched in "position" order.
CREATE TABLE "FinderCell" (
  "position" INTEGER NOT NULL PRIMARY KEY CHECK ("position" >= 0),
  "country" TEXT NOT NULL CHECK ("country" IN ('CA', 'US')),
  "place" TEXT NOT NULL CHECK (length("place") BETWEEN 2 AND 120),
  "query" TEXT NOT NULL CHECK (length("query") BETWEEN 3 AND 80),
  UNIQUE ("country", "place", "query")
);

-- Pages already read for the current cell (Google gives at most three).
ALTER TABLE "DiscoveryCursor" ADD COLUMN "pageCount" INTEGER NOT NULL DEFAULT 0;
-- The old trades search left its place in the rotation here; the finder starts at the top of its grid.
UPDATE "DiscoveryCursor" SET "cellIndex" = 0, "pageToken" = NULL WHERE "id" = 1;

-- Domains already emailed outside the engine (older lists and Sent folders). Never found again.
CREATE TABLE "AgencySeen" (
  "domain" TEXT NOT NULL PRIMARY KEY CHECK (length("domain") BETWEEN 3 AND 254 AND "domain" = lower("domain")),
  "source" TEXT NOT NULL,
  "firstSeenAt" TEXT NOT NULL
);

-- One row per business website the finder has met. The page address each email was printed on and the
-- day it was read are the proof of where it came from.
CREATE TABLE "FinderSite" (
  "domain" TEXT NOT NULL PRIMARY KEY,
  "placeId" TEXT,
  "name" TEXT NOT NULL,
  "website" TEXT NOT NULL,
  "country" TEXT NOT NULL CHECK ("country" IN ('CA', 'US')),
  "city" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'queued' CHECK ("status" IN ('queued', 'passed', 'held', 'skipped', 'loaded')),
  "reason" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "grade" TEXT CHECK ("grade" IS NULL OR "grade" IN ('A', 'B', 'C')),
  "agencyType" TEXT,
  "ownerName" TEXT,
  "ownerRole" TEXT,
  "email" TEXT,
  "emailKind" TEXT CHECK ("emailKind" IS NULL OR "emailKind" IN ('personal', 'generic')),
  "emailSourceUrl" TEXT,
  "observation" TEXT,
  "evidence" TEXT,
  "evidenceUrl" TEXT,
  "addressCheck" TEXT CHECK ("addressCheck" IS NULL OR "addressCheck" IN ('ok', 'catch_all', 'unverified')),
  "aiLane" TEXT,
  "fetchedAt" TEXT,
  "batchId" TEXT,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL
);
CREATE INDEX "FinderSite_status" ON "FinderSite" ("status", "createdAt");

-- AI requests per day and lane, so the free allowance is never passed.
CREATE TABLE "FinderAiUsage" (
  "day" TEXT NOT NULL,
  "lane" TEXT NOT NULL,
  "requests" INTEGER NOT NULL DEFAULT 0 CHECK ("requests" >= 0),
  PRIMARY KEY ("day", "lane")
);

-- One batch per campaign per weekday.
CREATE TABLE "FinderLoad" (
  "day" TEXT NOT NULL,
  "campaignKey" TEXT NOT NULL,
  "batchId" TEXT,
  "rows" INTEGER NOT NULL DEFAULT 0,
  "note" TEXT,
  "at" TEXT NOT NULL,
  PRIMARY KEY ("day", "campaignKey")
);
