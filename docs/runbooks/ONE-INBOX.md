# One Inbox (first part)

Status on Nov 28, 2026: started on branch `aidan/one-inbox` (on top of `aidan/agency-finder`, so the
migration numbers follow each other). **Not released, not scheduled, reads no real mailbox.**

Built: tables (migration 0094) and, in `src/lib/inbox/`, read-only copying of new mail from a mailbox's
Inbox and Spam, sorting by rules, threading, and a list by status.

Not built: opening the real mailboxes and the schedule; logging the engine's own sends as outgoing
messages; linking leads; the AI lane; the Command Inbox tab; assigning and closing; the reply (send)
endpoint; phone alerts.

Not proven: against any real mail server. Copies of mail would live in the engine's database, which
both founders' sign-ins can reach.
