# Analytics & Reporting

`/analytics` — Overview · Messages · Inbox · AI · Automations · Campaigns.
API: `GET /analytics/*` (session, tenant, approved workspace, `analytics:view`);
CSV: `GET /analytics/export/{messages|agents|campaigns|ai|automations}` (`analytics:export`).

Everything is computed on request from rows the platform already keeps. There
is no second counter, no warehouse and no cache. Shared definitions live in
`packages/shared/src/analytics.ts`; SQL in `apps/api/src/analytics/`.

## Permissions

| Permission | Minimum role | Grants |
|---|---|---|
| `analytics:view` | Agent | every analytics view, including the per-agent table |
| `analytics:export` | Company Admin | CSV exports (a file leaves the platform) |

Managers do not export in this release: in the role model a Manager ranks
below Company Admin. A per-member ALLOW override grants it without a role
change.

## Date ranges and time zones

- Presets: Today, Yesterday, Last 7 days, Last 30 days (default), This month,
  Last month, Custom (inclusive `from`/`to`, max 366 days, not in the future).
- Day boundaries use the **workspace scheduling time zone** — Campaign
  settings → default schedule time zone, UTC when unset. It is the only
  workspace-level zone CloudVision stores today, so analytics reuses it rather
  than adding a duplicate field; every viewer sees the same numbers whatever
  their browser zone. A future settings cleanup may rename it into a general
  *Workspace Timezone*; analytics will follow that setting unchanged.
- Buckets: hourly for 1–2 day ranges, daily up to 92 days, weekly beyond.
- Comparison: the equal-length period immediately before. An in-progress
  period (Today, This month) is compared with the same elapsed span only.
  No percentage is shown when the previous count is below 10, or when either
  period has fewer than 5 first responses (the previous value is shown instead).

## Message metrics

Counted by message `created_at` in the range.

| Metric | Definition |
|---|---|
| Sent | outbound with status SENT, DELIVERED or READ (accepted by Meta) |
| Pending | outbound still PENDING — excluded from every rate |
| Attempted | sent + failed |
| Delivered | status DELIVERED/READ, or a delivered/read timestamp (a read message was delivered even if that callback was lost) |
| Delivery rate | delivered ÷ attempted |
| Read rate | read ÷ delivered (a lower bound: recipients can disable receipts) |
| Failure rate | failed ÷ attempted |

An empty denominator is `null` and renders as "—", never 0%, NaN or Infinity.

## Message source (outbound origin)

`messages.source` (`MessageSource`, nullable) records which execution path
sent an outbound message. The send path writes it at creation; it is never
derived from text. Inbound messages leave it NULL.

| Source | Written by |
|---|---|
| `HUMAN_INBOX` | Inbox reply, image, voice note, "message a number", Templates page send (signed-in teammate) |
| `AI_AGENT` | AI Agent reply (standalone auto-reply and the automation AI node) |
| `AUTOMATION` | Automation Send Text / Send Template steps |
| `CAMPAIGN` | Campaign dispatcher |
| `PUBLIC_API` | `POST /v1/messages/text`, `POST /v1/messages/template` |
| `SYSTEM` | Platform notices — the AI handover courtesy message |
| `OTHER` | Reserved for a future path that cannot be classified |

`sendReply`, `startConversation` and `sendTemplate` take `source` as a
required parameter, so a new caller cannot compile without stating its
origin. A template is message *content*, not an origin; template analytics
uses `messages.template_id` and is unaffected.

Rows created before the column existed stay NULL — there is no backfill.
For them only, analytics falls back to durable links, in this precedence:

| Fallback | Proven by |
|---|---|
| Campaign | `campaign_recipients.meta_message_id` = message's Meta id |
| AI Agent | `ai_generations.outbound_message_id` |
| Automation | Send Text / Send Template step `output.messageId` |
| Public API | `api_idempotency_keys.client_request_id` (requests sent with an Idempotency-Key) |
| Teammates | `created_by_user_id` set |
| Other / unattributed | none of the above (older keyless API sends, older handover notices) |

The Messages tab states how many outbound messages carry a recorded source
and how many were attributed by the fallback.

## Human response time

Recomputed from messages with the same rule the Inbox records live
(`InboxService.humanResponseUpdate`): a reply by a signed-in teammate is a
response only if a customer message was waiting (latest inbound after the
previous human reply); duration runs from that latest inbound. AI,
automation, campaign, API and system sends carry no user, so they never count
and never end the wait. "First response" is a conversation's first-ever such
event. Unanswered conversations are excluded, never counted as zero.

Resolved counts come from the audit trail (`conversations.status_changed` →
RESOLVED), per acting teammate. Assignment and queue figures are the current
state, because assignment history is not stored.

## Quota

The allowance card reuses `OutboundMessageQuotaService.usage()` (plan +
active allowance, reservation ledger, UTC month). The daily bars count
outbound **message rows**; the ledger counts **admitted sends**, including
campaign recipients reserved at launch and sends Meta rejected before a row
existed. The two are expected to differ. Recording `source` changes neither.

## Migrations and indexes

- `20260925090000_analytics_indexes` — `messages (organization_id,
  company_id, created_at)` and `automation_runs (organization_id, company_id,
  started_at)`.
- `20260925100000_message_source` — `MessageSource` enum and nullable
  `messages.source`: metadata-only in PostgreSQL, no rewrite, no backfill. No
  index on `source`: every report already narrows by workspace and date.

Both indexes use a plain `CREATE INDEX`, which blocks writes to the table
while it builds. At current production scale that is well under a second. At
materially larger scale, reconsider `CREATE INDEX CONCURRENTLY` (run outside
Prisma's transactional migration) or another online strategy.

## Known limitations

- Knowledge-hit rates: `ai_generations` does not record retrieval — not shown.
- Messages sent before `messages.source` existed can only be attributed by
  the fallback; older keyless API sends and handover notices stay "Other".
- Per-agent history of assignment is not stored; "Assigned now" is a snapshot.
- Campaign figures come from recipient rows; message analytics from message
  rows. A recipient Meta rejected before a message row existed appears in
  campaign "failed" but not in message totals.
- Campaign *test* sends call Meta directly and create no message row.

## Local demo data

`npm run seed:local-analytics --workspace @cloudvision/database` — local
only: refuses `NODE_ENV=production`, idempotent, never referenced by the
production seeds or any deploy step. Its campaigns are COMPLETED or PAUSED
(never RUNNING/QUEUED/SCHEDULED) and its automation runs and AI generations
are terminal, so no worker picks any of it up.
