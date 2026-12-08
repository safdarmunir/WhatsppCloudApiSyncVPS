# CloudVision WhatsApp Platform — Audit & Build Plan

**Prepared for:** Cloud Vision Consultancy (SMC-PVT) LTD
**Date:** 2026-07-30
**Status:** Planning only. No application code has been written in this repository yet.

## 0. Scope and method

This document is a read-only audit of two existing local repositories, followed by the build plan
for a new repository at `C:\Users\Safdar Munir\Documents\cloudvision-whatsapp-platform`. Neither
reference repository was modified:

1. `C:\CloudVision\cloudvision-whatsapp-saas` — an in-progress, phase-built (Phase 1–4) multi-tenant
   SaaS backend/frontend foundation, already implementing tenancy, Meta Embedded Signup, durable
   webhook processing, and a reviewer-vertical-slice inbox. It has its own `docs/ARCHITECTURE.md`
   and phase plan/result docs.
2. `C:\CloudVision\wacrm` — a mature, feature-rich, single-tenant, self-hosted WhatsApp CRM (Next.js +
   Supabase, MIT-licensed, upstream author Arnas Donauskas). It has an existing, extremely detailed
   audit at `C:\CloudVision\wacrm\docs\WACRM_AUDIT.md` (dated 2026-07-29) that this plan treats as an
   authoritative input rather than re-deriving.

**Key finding that shapes this whole plan:** `cloudvision-whatsapp-saas` is not just architectural
inspiration — it is a working reference implementation of almost exactly the backend this project
needs (organization/company/membership tenancy, Meta connection lifecycle, durable inbox/outbox,
Prisma schema, Docker/Caddy production deployment to `cloudvisionconsultancy.com`). `wacrm` is not a
backend to copy — its own audit concludes it is unsafe to refactor in place as a multi-tenant data
plane — but its **UI layer** (inbox, dashboard, settings, layout shell, shadcn/base-ui primitives) is
mature, accessible-ish, themeable, and largely stateless-renderable, making it a strong front-end
reference once rewired to a tenant-aware API.

The new platform therefore is planned as: **the `cloudvision-whatsapp-saas` architecture as the
backend blueprint, the `wacrm` component library as the UI blueprint**, combined into one new,
independently owned codebase — not a fork of either.

---

## 1. Audit — `cloudvision-whatsapp-saas` (backend/architecture reference)

### 1.1 What exists today

| Area | Reference path | Notes |
|---|---|---|
| Monorepo | `package.json`, `apps/`, `packages/` | npm workspaces: `apps/api` (NestJS), `apps/web` (Next.js), `apps/worker` (BullMQ), `packages/{auth,config,database,events,meta,rbac,shared}` |
| Tenancy schema | `packages/database/prisma/schema.prisma` | `User → OrganizationMembership → Organization → Company → CompanyMembership (+ permission overrides)`, `Team`/`WorkQueue`/`TeamMember`/`QueueMember`, `TeamInvitation`, append-only `AuditEvent` |
| Meta connection lifecycle | `schema.prisma` models `MetaConnection`, `EmbeddedSignupState`, `MetaAuthorizationGrant`, `EncryptedCredential`, `WhatsAppBusinessAccount`, `WhatsAppPhoneNumber`, `MetaWebhookSubscription`, `MetaConnectionHealth`, `MetaConnectionLifecycleEvent` | Full state machine with statuses (`DRAFT→AUTHORIZING→CONNECTED→VALIDATING→ACTIVE→DEGRADED/REVOKED/DISCONNECTED/FAILED`) |
| Messaging schema | `schema.prisma` models `Contact`, `Conversation`, `Message`, `WhatsAppTemplate`, `MetaWebhookEvent`, `UnmappedMetaWebhookEvent` | Every table carries `organizationId` + `companyId`; composite unique/foreign keys everywhere; `Message` has a unique `(org, company, metaMessageId)` **and** a unique `(org, company, clientRequestId)` for idempotent client sends |
| Auth | `packages/auth/src/index.ts` | `SupabaseJwtVerifier` verifies bearer JWT against Supabase JWKS with issuer/audience check (via `jose`); browser never gets a service-role key |
| API request pipeline | `docs/ARCHITECTURE.md` §"Request authorization" | `SupabaseAuthGuard` → `TenantContextMiddleware` (validates `x-organization-id`/`x-company-id` headers as UUIDs) → `TenantAccessGuard` (proves active membership) → `PermissionGuard` (capability check) → tenant-scoped repository (repeats both IDs in every query) |
| API modules | `apps/api/src/{common/{auth,rate-limit,rbac,tenant},database,health,memberships,meta,redis,super-admin,webhooks,whatsapp,workspaces}` | `webhooks/meta-webhook.controller.ts` + `.service.ts` + `meta-webhook-job.publisher.ts`; `meta/meta.controller.ts` + `meta-health-job.publisher.ts` + `meta.tokens.ts` (typed Meta error mapping) |
| Web app | `apps/web/src/app/{(platform)/{dashboard,inbox,settings,templates},login,integrations/whatsapp,super-admin/meta-health}` | Next.js App Router BFF; `apps/web/src/app/api/backend` proxies to the NestJS API server-to-server |
| Queues | Redis + BullMQ, dedicated `apps/worker` process | `maxRetriesPerRequest: null`; every job passes a strict tenant envelope schema (org ID, company ID, event ID, event type, actor, timestamp, payload) |
| Credential encryption | `docker-compose.production.yml` (`CREDENTIAL_ENCRYPTION_PROVIDER=aws-kms`) vs. dev (`development` provider, rejected when `NODE_ENV=production`) | AES-256-GCM with AAD binding company ID + credential record ID + purpose + schema version; production requires KMS |
| Docker/deploy | `docker-compose.yml`, `docker-compose.production.yml`, `docker-compose.real-meta.yml`, `infrastructure/docker/{api,worker,web,migrate}.Dockerfile`, `infrastructure/caddy/Caddyfile{,.production,.real-meta}` | Production stack: `postgres`, `redis`, one-shot `migrate` service gated on `service_healthy`, `api`, `worker`, `web`, `caddy` (auto-TLS via ACME) |
| Production domains already chosen | `docker-compose.production.yml`, `infrastructure/caddy/Caddyfile.production` | `app.cloudvisionconsultancy.com` (web), `api.cloudvisionconsultancy.com` (API + Meta webhook callback at `/webhooks/meta/whatsapp`) |
| Ops scripts | `scripts/{meta-connection-health,meta-diagnose,meta-webhook-status,production-preflight,run-required-test}.mjs` | CLI diagnostics already built for connection health, webhook subscription status, and a pre-deploy preflight check |
| Reviewer/seed flow | `README.md`, `npm run seed:reviewer` | Deterministic seed of one org/company/owner membership/workspace selection for Meta App Review, using `SUPABASE_SERVICE_ROLE_KEY` only in the seed script, never in running services |
| Test gates | `README.md` "Verification" | `format:check`, `lint`, `typecheck`, `test:unit`, `test:isolation` (real Postgres), `test:embedded-signup`, `build`, `docker compose config -q` for both compose files |

### 1.2 Deliberately out of scope in the reference project (Phase 3/4 boundary)

Per `docs/ARCHITECTURE.md` and `README.md`: campaigns/broadcast, billing, general automation, AI
features, media handling, and a full production-grade operations inbox are explicitly **not** yet
built in `cloudvision-whatsapp-saas`. Only: identity/tenancy, Meta Embedded Signup + connection
management, template sync + one template send, signed webhook processing, and a minimal inbox.

### 1.3 Known remaining gaps (stated in the reference project's own docs)

From `docs/ARCHITECTURE.md` §"Remaining production prerequisites": a concrete production KMS
provider is wired but not yet operationally drilled; transactional outbox monitoring/recovery,
explicit dead-letter operations, media object storage, Meta usage telemetry, centralized
observability/alerting, backups/PITR drills, and scheduled (not just on-demand) connection health
are still open. Real Meta review readiness needs manual validation with a dedicated test WABA
(`docs/PHASE_4_REAL_META_RUNBOOK.md`).

### 1.4 Verdict

Treat `cloudvision-whatsapp-saas` as the **architectural source of truth** for tenancy, Meta
connection lifecycle, webhook durability, credential encryption, and Docker/Caddy production
deployment. The new platform should follow the same shape rather than reinvent it, while filling the
gaps in §1.3 and adding the product surface (contacts, pipelines/CRM views, broadcasts, automations)
that phase 3/4 deliberately left out.

---

## 2. Audit — `wacrm` (UI/layout reference)

`wacrm/docs/WACRM_AUDIT.md` is a 492-line, 23-section audit already performed against this exact
repository at commit `d9390a80...`. This plan does not repeat that work; it summarizes the
conclusions relevant to reuse decisions and defers to that document for exact file/line evidence.

### 2.1 Executive conclusion of the existing WACRM audit

> "This repository is a capable single-workspace prototype... It is **not** a safe foundation to
> refactor in place into Cloud Vision's commercial multi-tenant SaaS data plane."

Top confirmed issues (severity Critical/High) driving that conclusion: viewers can trigger real Meta
sends because several routes check auth but not role before calling Meta; webhook status updates key
off a globally-unique-assumed but not-actually-unique Meta message ID, causing possible cross-tenant
updates; no durable dedup on inbound messages; unsafe invitation redemption can delete a shared
account; several `SECURITY DEFINER` SQL functions retain default `PUBLIC` execute; the schema allows
only one account per user and one WhatsApp config per account (not organization/company/membership);
background processing is request-lifetime-bound or a fragile cron, with no outbox/retry/lease/DLQ.

**Decision inherited from that audit and adopted here: do not port `wacrm`'s Supabase schema, RLS
policies, or route handlers.** `cloudvision-whatsapp-saas` already supplies the corrected schema and
request pipeline for every one of these failure modes (see §1.1 table — composite tenant FKs, role
guards ahead of Meta calls via `PermissionGuard`, unique `(org, company, metaMessageId)`, KMS-backed
credential vault, append-only `AuditEvent`).

### 2.2 Reusable WACRM UI/layout — concrete inventory

The existing WACRM audit's §17 ("Reusable components") and §2 ("Repository and application
structure") already identify these as informational/reusable. This plan narrows that list to what
was actually opened and verified in this session, with adaptation notes.

| Component | Path in `wacrm` | Reuse verdict | Adaptation required |
|---|---|---|---|
| App shell: sidebar | `src/components/layout/sidebar.tsx` | Reuse structure and interaction (mobile drawer, active-route highlighting, unread dot, role chip, account-strip pattern, avatar/dropdown footer) | Replace `useAuth`/`useTotalUnread`/`useUnreadNotifications` hooks (Supabase-direct) with calls into the new platform's typed API client; replace `AccountRole` (`owner/admin/agent/viewer`) with the new `MembershipRole` enum (`OWNER/ADMIN/AGENT/VIEWER` — already aligned in `cloudvision-whatsapp-saas` schema); add an organization/company **workspace switcher**, which WACRM has no equivalent for (WACRM is one-account-per-user) |
| App shell: header | `src/components/layout/header.tsx` | Reuse (mobile hamburger, page-title-by-route map, theme toggle, account dropdown) | Same auth/data rewiring as sidebar |
| Theme toggle | `src/components/layout/mode-toggle.tsx` | Reuse as-is (pure UI) | None expected |
| Inbox UI | `src/components/inbox/{conversation-list,message-thread,message-bubble,message-composer,message-actions,message-reactions,contact-sidebar,template-picker,quick-reply-picker,reply-quote,ai-thread-banner}.tsx` | Reuse visual/interaction design; **rebuild data layer** | WACRM's inbox reads/writes Supabase directly and via `src/app/api/whatsapp/*` routes that the WACRM audit flags Critical (WA-01 send, WA-02 react — role check missing before Meta call; WH-04/05/06/07/08/09/10 — unscoped/non-idempotent webhook correlation). The new platform's inbox must call the new API's tenant-scoped, permission-guarded, idempotent send/receive endpoints instead. `ai-thread-banner.tsx` is out of scope for the initial build (no AI feature planned yet) but the component can be retained inert. |
| Dashboard widgets | `src/components/dashboard/{metric-card,activity-feed,conversations-chart,pipeline-donut,quick-actions,response-time-chart,empty-state,skeleton}.tsx` | Reuse presentation; replace data fetching with new API queries | Recharts-based; no tenant-scoping concerns in presentation layer itself |
| Settings shell | `src/components/settings/{settings-rail,settings-panel-head,settings-chip,settings-sections,settings-overview,role-meta}.tsx` | Reuse navigation shell pattern | Sections list must be re-derived per new product scope (see §2.3 for what to drop) |
| Settings: members/invites | `src/components/settings/{members-tab,invite-member-dialog}.tsx` | Reuse UI; **do not reuse** underlying invitation RPC model | WACRM audit: invitation redemption can delete the wrong account (Critical). New platform already has `TeamInvitation` + org/company membership tables designed correctly in `cloudvision-whatsapp-saas`. |
| Settings: WhatsApp config | `src/components/settings/whatsapp-config.tsx` | **Do not reuse the flow** (manual token paste, no Embedded Signup) | Replace entirely with the new platform's Embedded Signup UI, modeled on `apps/web/src/app/integrations/whatsapp` + `apps/web/src/components/meta` in `cloudvision-whatsapp-saas` |
| Settings: templates | `src/components/settings/template-manager.tsx` | Reuse UI/table pattern | Backing uniqueness must move from `(user_id, name, language)` to `(org, company, wabaId, metaTemplateId)` per the new schema |
| UI primitives | `src/components/ui/*` (accordion, alert, avatar, badge, button, card, checkbox, dialog, dropdown-menu, input, label, popover, radio-group, scroll-area, select, separator, sheet, switch, table, tabs, textarea, tooltip) | Reuse directly | shadcn/Base UI + Tailwind v4; these are stateless and framework-generic — lowest-risk reuse in the whole audit |
| i18n | `messages/en.json`, `src/i18n/` (next-intl) | Reuse pattern if multi-language is wanted | Optional; not required for MVP |
| Presence | `src/hooks/use-presence.ts`, `src/lib/presence.ts` | Reuse concept only | WACRM audit flags presence as not membership/queue-aware (Medium); redesign keyed by `CompanyMembership` once queues/teams exist |

### 2.3 WACRM features to explicitly **not** carry into the initial build

Per the existing WACRM audit's "components that should be rebuilt" (§18) and this project's own
scope: pipelines/deals, broadcasts, automations, flows, AI reply/knowledge, and quick replies exist
in WACRM's UI but have no correspondingly safe backend in either reference project yet. They are
good future-phase candidates (UI can be parked, unwired, behind a feature flag) but are **not** part
of this build's milestones (§6). Building them now against an unfinished durable-execution backend
would reproduce WACRM's Critical/High findings (WA-07/WA-08 browser-orchestrated campaign fan-out,
no leased job queue for automations).

### 2.4 Licensing note (carried from the existing WACRM audit §19)

WACRM is MIT-licensed (copyright Arnas Donauskas). Cloud Vision may reuse and modify it commercially,
but must preserve the MIT notice/copyright for any copied source and maintain a third-party
attribution file. MIT does not cover Meta/WhatsApp trademarks or WACRM's own branding assets — all
icons/branding must be replaced. No production secrets, tokens, or account identifiers were found in
WACRM's tracked source in either audit.

---

## 3. Final architecture (new platform)

### 3.1 Process/service topology

```mermaid
flowchart LR
  Browser["Browser<br/>HttpOnly Supabase session"] -->|"same-origin + Origin check"| Web["Next.js web (BFF)<br/>WACRM-derived UI"]
  Web -->|"Supabase access token + org/company headers"| API["NestJS API<br/>trusted write boundary"]
  API -->|"verify JWT (issuer/audience/JWKS)"| Supa["Supabase Auth"]
  API -->|"tenant-scoped Prisma queries"| DB["PostgreSQL"]
  API -->|"enqueue tenant-envelope job"| Redis["Redis (BullMQ)"]
  Redis --> Worker["Worker process"]
  Worker -->|"tenant-scoped Prisma queries"| DB
  Browser -->|"Facebook Login for Business"| Meta["Meta Embedded Signup"]
  API -->|"code exchange / discovery / subscribe"| Meta
  Worker -->|"scheduled health check"| Meta
  Meta -->|"signed webhook"| API
  API -->|"durable inbox row, ack after commit"| DB
  Worker -->|"claim + process inbox row"| DB
  API -->|"decrypt via KMS"| KMS["Cloud KMS"]
```

This is the same shape as `cloudvision-whatsapp-saas` (`docs/ARCHITECTURE.md` §"System boundaries"),
carried forward unchanged because it already satisfies the hard requirements this project also has:
browser never holds a Supabase service-role key or Meta token; the API is the only Meta-call and
credential-decrypt boundary; Postgres is authoritative, Redis is not.

### 3.2 Monorepo layout

```
cloudvision-whatsapp-platform/
├── apps/
│   ├── api/          # NestJS — auth guard, tenant guard, permission guard, domain modules
│   ├── worker/        # BullMQ processors: webhook inbox drain, outbound dispatch, health checks
│   └── web/            # Next.js App Router — BFF, WACRM-derived UI, no service-role key
├── packages/
│   ├── database/      # Prisma schema + migrations (source of truth, §4)
│   ├── auth/            # Supabase JWT verification, invitation token hashing (shared)
│   ├── meta/            # Typed Meta Graph API client, Embedded Signup helpers, error taxonomy
│   ├── rbac/            # Role rank + permission capability helpers
│   ├── events/          # Tenant job-envelope schema, BullMQ queue names/contracts
│   ├── shared/          # Cross-cutting types (RequestIdentity, etc.)
│   └── ui/              # WACRM-derived design system: primitives + inbox/dashboard/settings shells
├── infrastructure/
│   ├── docker/          # api/worker/web/migrate Dockerfiles
│   └── caddy/           # Caddyfile(.production)
├── scripts/            # meta-diagnose, connection-health, webhook-status, production-preflight
└── docs/
```

Rationale for a new `packages/ui`: WACRM's components live inline under `src/components/**` in a
single Next.js app with no package boundary. Extracting a `packages/ui` keeps the design system
reusable if a future admin/super-admin app is split out (the reference project already has a
`super-admin` route group), and forces the "presentation vs. data" separation that §2.2 requires
component-by-component.

### 3.3 Tenancy model

Adopt `cloudvision-whatsapp-saas`'s model unchanged: `Organization` (customer tenant) → `Company`
(business unit, e.g. a brand/region) → `CompanyMembership` (many-to-many, role-ranked, permission
overrides) with a parallel `OrganizationMembership`. `Team`/`WorkQueue`/`TeamMember`/`QueueMember`
exist for future routing/assignment. Every business-domain row carries both `organizationId` and
`companyId`; every foreign key to a tenant-owned parent is composite on `(organizationId, companyId,
parentId)`, which Postgres enforces — this is the direct fix for WACRM audit finding "child RLS
validates only one side of several relationships" (§5.2 of that audit).

### 3.4 Request authorization pipeline

Unchanged from `cloudvision-whatsapp-saas`, because it already closes every WACRM Critical finding
about role checks happening after (or never before) an external Meta call:

1. `SupabaseAuthGuard` — verify bearer JWT against Supabase JWKS (issuer + audience pinned).
2. `TenantContextMiddleware` — require `x-organization-id` + `x-company-id` headers, validate as UUID.
3. `TenantAccessGuard` — prove an *active* membership exists for that exact `(org, company)` tuple.
4. `PermissionGuard` — declarative per-route capability check (e.g. `messages:send`,
   `connections:manage`) evaluated **before** the handler body runs, i.e. before any credential read
   or Meta API call. This directly fixes WACRM WA-01 through WA-04 and WA-10.
5. Tenant-scoped repository layer — every query method requires and repeats `organizationId` +
   `companyId`; no "trust the caller already filtered" convention (fixes WACRM's service-role
   fragile-convention finding, §13 of that audit).

### 3.5 Frontend architecture

Next.js App Router BFF, same posture as `cloudvision-whatsapp-saas/apps/web`: the browser holds only
an HttpOnly Supabase session cookie and public Supabase config; a server-side proxy
(`apps/web/src/app/api/backend`-equivalent) attaches the verified access token and tenant headers
before forwarding to the API, and rejects mutating requests with a mismatched `Origin`. WACRM's UI
components are ported into `packages/ui` and rewired to call this BFF instead of Supabase directly —
this is the mechanical fix for the WACRM audit's "direct browser/PostgREST queries... make
authorization, entitlement, auditing hard to centralize" finding (§21).

---

## 4. Database schema

### 4.1 Baseline

Start from `cloudvision-whatsapp-saas/packages/database/prisma/schema.prisma` verbatim as the schema
baseline (already covers: `User`, `Organization`, `Company`, `OrganizationMembership`,
`CompanyMembership`, `CompanyMembershipPermission`, `WorkspacePreference`, `Team`, `TeamMember`,
`WorkQueue`, `QueueMember`, `TeamInvitation`, `AuditEvent`, `MetaConnection`,
`EmbeddedSignupState`, `MetaAuthorizationGrant`, `EncryptedCredential`, `WhatsAppBusinessAccount`,
`WhatsAppPhoneNumber`, `WhatsAppTemplate`, `Contact`, `Conversation`, `Message`,
`MetaWebhookEvent`, `UnmappedMetaWebhookEvent`, `MetaWebhookSubscription`,
`MetaConnectionHealth`, `MetaConnectionLifecycleEvent`, `PlatformAdministrator`).

Do not copy any WACRM Supabase migration (`supabase/migrations/001`–`036`) as schema. They are
reference-only for **feature shape** (e.g. what fields a template or contact needs), re-implemented
against the tenant-correct tables above. Where WACRM has a feature with no home yet in the baseline
schema (contacts already exist; tags/custom fields/notes, pipelines/deals, broadcasts, automations,
quick replies do not), add new tables in the same tenant-scoped composite-FK style — never a bare
`user_id`-owned or single-tenant-uniqueness table (the exact pattern the WACRM audit calls out
repeatedly as High/Critical: §12 "material single-tenant assumptions").

### 4.2 Concrete additive gaps vs. this project's product scope

The baseline schema (§4.1) supports identity/tenancy, one connection lifecycle, template sync,
one-to-one conversations/messages, and platform admin. To reach a usable CRM inbox product per the
milestones in §6, these tenant-scoped additions are needed (composite-keyed the same way as existing
tables):

| New concept | Composite-key shape | Why (vs. WACRM's flawed version) |
|---|---|---|
| `ContactTag` / `Tag` | `(organizationId, companyId, id)`, join keyed by both parent IDs | WACRM's `contact_tags` only validates one side of the relationship (WACRM audit §5.2) |
| `Note` on contact | `(organizationId, companyId, contactId, id)` | — |
| `WebhookInbox` (durable ack-then-process row) | `(organizationId?, eventDigest)` unique, or global digest for pre-tenant-resolution rows, mirroring `MetaWebhookEvent`/`UnmappedMetaWebhookEvent` already in baseline | Baseline already has this exact pattern — extend it, do not replace with WACRM's ack-in-`after()` approach (WACRM audit WH-03, Critical) |
| `OutboundMessageCommand` / outbox | `(organizationId, companyId, id)`, unique `clientRequestId` | `Message` already has a unique `clientRequestId`; add an explicit outbox row *before* the Meta call so a failed persist after a successful Meta send is reconciled, not silently duplicated (fixes WACRM WA-05) |
| `AssignmentHistory` | `(organizationId, companyId, conversationId, id)` | WACRM's `assigned_agent_id` isn't constrained to a member (WACRM audit, High) — require FK to `CompanyMembership` |

Pipelines/deals, broadcasts, and automations are deliberately **not** in this additive list — see
§2.3 and §6 (later milestones, once the durable execution/queue foundation is proven under real
traffic).

### 4.3 Migration tooling

Prisma migrate (as in the reference project), not Supabase CLI migrations. This project does not use
Supabase Postgres/RLS/Realtime as the data plane — it uses Supabase strictly as the **identity
provider** (Auth/JWKS), exactly as `cloudvision-whatsapp-saas` already does. This sidesteps the
entire class of WACRM findings that stem from relying on RLS as the primary authorization boundary
(WACRM audit §5.2, §13) — RLS is not in play at all here; the NestJS tenant pipeline (§3.4) is.

---

## 5. Authentication

- **Identity provider:** Supabase Auth (email/password to start, matching both reference projects).
  The web BFF calls `getUser()` / refresh in middleware; session cookies are HttpOnly, Secure in
  production, `SameSite=Lax`.
- **Token verification:** `packages/auth`'s `SupabaseJwtVerifier` (ported near-verbatim from
  `cloudvision-whatsapp-saas/packages/auth/src/index.ts`) — verifies against the Supabase JWKS
  endpoint with pinned issuer/audience via `jose`, never trusts an unverified JWT claim.
  `extractBearerToken` enforces exactly one `Bearer <token>` scheme.
- **No public self-registration initially.** Mirror the reference project's reviewer-seed pattern
  (`npm run seed:reviewer` equivalent) for controlled account bootstrap until a signup flow with
  proper password/email-verification policy is designed — this avoids WACRM's audit finding that
  password policy is only enforced client-side (WACRM audit §3, Medium) and its broken
  password-reset callback route (WACRM audit §3, Medium — routes referenced but never implemented).
- **Invitations:** `TeamInvitation` (baseline schema) — hashed token (`hashInvitationToken` /
  `createInvitationToken` in `packages/auth`), expiry, explicit accept — modeled on WACRM's UX
  (`invite-member-dialog.tsx`, `members-tab.tsx`) but backed by the corrected membership-join model,
  never WACRM's account-deleting `redeem_invitation` RPC (WACRM audit §6, Critical).
- **MFA / session/device management / anomaly detection:** explicitly deferred (matches both
  reference projects' current state) — noted as a post-MVP hardening item, not a launch blocker.

---

## 6. Tenant isolation

Tenant isolation is enforced at three independent layers, so that a bug in any one layer does not
produce cross-tenant access on its own — this redundancy is the direct answer to the WACRM audit's
repeated finding that isolation depended on a single mechanism (RLS, or "remember to filter by
account_id") that was sometimes incomplete:

1. **Schema level:** composite foreign keys `(organizationId, companyId, parentId)` on every
   tenant-owned child table (§3.3, §4.1) — a row physically cannot reference a parent in another
   tenant; Postgres rejects the insert.
2. **Request level:** the four-guard pipeline in §3.4 — a request cannot reach a handler without a
   proven active membership for the exact tenant tuple in its headers, and cannot perform the
   handler's side effect without the specific permission.
3. **Repository level:** every tenant-scoped Prisma query method takes `organizationId` +
   `companyId` as required parameters and includes them in the `where` clause — not an optional
   filter a caller can forget.

Explicit tests required before any tenant-facing feature ships (this is new relative to both
reference projects — the existing WACRM audit flags "no SQL/RLS integration test harness" as High,
and `cloudvision-whatsapp-saas`'s own `test:isolation` suite should be the template):
- Cross-tenant read/write attempt for every new table, using two seeded organizations.
- Every role (`OWNER/ADMIN/AGENT/VIEWER`) × every mutating route, asserting the exact permission
  boundary (this is the automated regression test the WACRM audit says was missing and is the
  direct guard against WACRM's WA-01–WA-04-style "viewer causes a real Meta send" defects).
- Webhook correlation tests proving a status/template update can only ever affect the one connection
  it was routed to by `(wabaId, phoneNumberId)`, never a global ID match (fixes WACRM WH-05/WH-06/WH-07/WH-10).

---

## 7. Meta Embedded Signup

Adopt the `cloudvision-whatsapp-saas` lifecycle wholesale (`docs/ARCHITECTURE.md`
§"Meta connection lifecycle", schema models in §1.1): this is the single largest capability gap in
WACRM (its audit, §7, rates WACRM's setup as High severity precisely because it has *no* Embedded
Signup — manual Phone Number ID/WABA ID/token/verify-token entry only).

Flow to implement:
1. Browser requests a signed, short-TTL `EmbeddedSignupState` from the API (state + nonce hash,
   single-use, tenant + user scoped, `META_STATE_TTL_SECONDS`-bounded).
2. Browser completes Facebook Login for Business; receives a one-time authorization code, POSTs it
   immediately to the API (code never touches any browser-persisted storage or third-party script
   beyond Meta's own launcher).
3. API alone exchanges the code (`MetaAuthorizationGrant`, hashed code, unique per state — replay of
   a consumed state is rejected; a different code against a consumed state is rejected).
4. API validates discovered business portfolio/WABA/phone numbers, persists them under the exact
   tenant tuple (`WhatsAppBusinessAccount`, `WhatsAppPhoneNumber`), encrypts the resulting user
   access token (`EncryptedCredential`, AES-256-GCM, AAD-bound to company ID + credential ID +
   purpose + schema version; KMS-wrapped in production via `CREDENTIAL_ENCRYPTION_PROVIDER=aws-kms`,
   rejecting the development provider whenever `NODE_ENV=production`).
5. API subscribes each WABA to the platform's webhook app (`MetaWebhookSubscription`) and enqueues a
   tenant-bound health check (`MetaConnectionHealth`, `MetaConnectionLifecycleEvent`).
6. All lifecycle actions are written to both the domain lifecycle stream and the general append-only
   `AuditEvent` — neither ever contains tokens, codes, ciphertext, or keys.

UI: reuse WACRM's settings-panel visual language (`settings-rail.tsx`, `settings-panel-head.tsx`,
card/dialog primitives) for the connection screen, but the actual flow/state machine and API calls
come from `cloudvision-whatsapp-saas/apps/web/src/app/integrations/whatsapp` +
`apps/web/src/components/meta`, not from WACRM's `whatsapp-config.tsx`.

Operational scripts to port as-is: `scripts/meta-diagnose.mjs`, `scripts/meta-connection-health.mjs`,
`scripts/meta-webhook-status.mjs`.

---

## 8. Webhook processing

Adopt the reference project's durable-inbox design; this is the direct fix for the WACRM audit's
single highest-severity operational finding (WH-03: "POST returns 200 and then processes in
`after()`... runtime termination or timeout can permanently lose an event Meta considers accepted" —
Critical) plus WH-04 (no dedup constraint), WH-05/WH-06/WH-07 (unscoped/ambiguous status
correlation), WH-08 (no forward-only status-transition guard), WH-09 (racy unread-count
read-modify-write), and WH-10 (unscoped template-status updates):

1. **GET (verification):** single app-level verify token check — never WACRM's pattern of
   decrypting every tenant's stored verify token until one matches (WACRM WH-02, High).
2. **POST (delivery):** verify `X-Hub-Signature-256` over the *unmodified raw body* using the
   platform-level Meta app secret (constant-time compare) — this part of WACRM (WH-01) is already
   rated Informational/correct and is kept.
3. Insert a durable event row keyed by a content digest (`MetaWebhookEvent.eventDigest`, unique per
   `(organizationId, companyId)`, or `UnmappedMetaWebhookEvent.eventDigest` globally-unique when the
   `(wabaId, phoneNumberId)` pair doesn't yet resolve to a connection) **inside the same transaction**
   that produces the 200 acknowledgement. Acknowledge only after the durable commit succeeds.
4. Enqueue only the event's internal UUID onto the BullMQ tenant-envelope queue — the payload itself
   already lives durably in Postgres.
5. Worker claims the job, resolves the exact `(wabaId, phoneNumberId)` → connection/company, and
   transactionally: upserts contact → upserts conversation → inserts message with a unique
   `(organizationId, companyId, metaMessageId)` constraint (idempotent against Meta retries) →
   atomically increments unread count and creates any "first inbound" side effects in the same
   transaction (fixes WH-09) → applies status transitions through a monotonic rank guard so a
   delayed/out-of-order status can never regress `READ` back to `SENT` (fixes WH-08).
6. Failed jobs retry with backoff; after a bounded number of attempts they move to a dead-letter
   state with an operator replay path (this DLQ concept does not exist yet in either reference
   project as a first-class object — it is a genuine gap to build, called out as High in the WACRM
   audit §15 and as a "remaining production prerequisite" in the SaaS reference's own architecture
   doc).

---

## 9. Inbox

- **Backend:** conversations/messages/contacts already modeled tenant-correctly in the baseline
  schema (§4.1); outbound sends go through the outbox pattern in §4.2/§8 rather than calling Meta
  synchronously inside the request handler (fixes WACRM WA-05: "Meta send occurs before message
  insert... a retry can duplicate it").
- **Permission boundary:** sending, reacting, and any template/config mutation requires the
  `PermissionGuard` check (§3.4) to pass **before** the API reads the connection credential or calls
  Meta — this is the mechanical fix for WACRM's WA-01, WA-02, WA-04 (viewer-triggerable real Meta
  side effects).
- **Idempotency:** every client-initiated send carries a `clientRequestId`; the baseline schema
  already has a unique `(organizationId, companyId, clientRequestId)` constraint on `Message`, so a
  duplicate browser request (double-click, retry after timeout) resolves to the original result
  instead of a duplicate send.
- **UI:** port WACRM's inbox component set wholesale for layout/interaction — `conversation-list.tsx`
  (list + selection), `message-thread.tsx` + `message-bubble.tsx` (rendering, reply-to quoting via
  `reply-quote.tsx`), `message-composer.tsx` (compose + attach), `message-actions.tsx` +
  `message-reactions.tsx`, `contact-sidebar.tsx` (contact detail panel alongside the thread),
  `template-picker.tsx` (send outside the 24h window), `quick-reply-picker.tsx`. Rewire all data
  fetching/mutation from direct Supabase calls to the new BFF/API client. Media handling
  (`chat-media` in WACRM) is **not** ported as-is — WACRM's bucket is public with any-member
  write/delete (WACRM audit §5.4, High); the new platform needs private object storage with
  signed short-lived URLs and conversation-scoped authorization before any media send/receive ships
  (this is a milestone-4+ item, not MVP-blocking if text/template-only inbox ships first).
- **Realtime updates:** WACRM uses Supabase Realtime subscribed directly from the browser. The new
  platform should not grant the browser a Supabase Realtime channel over tenant data directly (same
  centralization concern as WACRM audit §21); prefer server-sent events or a authenticated
  WebSocket gateway proxied through the API, or poll-on-focus as an MVP-simple fallback, revisiting
  a push channel once the API-mediated pattern is proven.

---

## 10. Docker strategy

Adopt the reference project's four-image, environment-layered Compose setup:

- **Images:** `infrastructure/docker/{api,worker,web,migrate}.Dockerfile` — one-shot `migrate`
  service that runs Prisma migrate deploy and gates `api`/`worker` startup via
  `service_completed_successfully`; non-root users in every container (per
  `cloudvision-whatsapp-saas/docs/ARCHITECTURE.md` §"Reliability and scaling posture").
- **Compose files:**
  - `docker-compose.yml` — local dev (mock Meta mode, development credential-encryption provider,
    Postgres/Redis on Docker, host-run `npm run dev` per workspace against `localhost` hostnames).
  - `docker-compose.real-meta.yml` — local stack fronted by a tunnel (ngrok/Cloudflare) for
    validating real Meta Embedded Signup + webhook delivery against dedicated non-production Meta
    test assets, mirroring `cloudvision-whatsapp-saas/docs/PHASE_4_REAL_META_RUNBOOK.md` exactly
    (never touch production tenant/Meta assets from this mode).
  - `docker-compose.production.yml` — `postgres`, `redis`, `migrate`, `api`, `worker`, `web`,
    `caddy`; every secret required via Compose's `${VAR:?set VAR}` fail-fast syntax; forces
    `CREDENTIAL_ENCRYPTION_PROVIDER=aws-kms` and `META_API_MODE=real` so a misconfigured production
    deploy cannot silently run with dev-mode encryption or mock Meta.
- **Reverse proxy:** Caddy with automatic ACME TLS, HSTS/`X-Content-Type-Options`/`X-Frame-Options`/
  `Referrer-Policy` headers, `-Server` header suppression — copy `infrastructure/caddy/Caddyfile.production`'s
  structure, updated to this platform's own domains (§11).
- **Preflight:** port `scripts/production-preflight.mjs` and `docker compose -f
  docker-compose.production.yml config -q` as a mandatory pre-deploy gate.

---

## 11. Production deployment to the existing VPS

The reference project's production Compose/Caddy config targets `app.cloudvisionconsultancy.com` /
`api.cloudvisionconsultancy.com` behind Caddy with ACME email `${CADDY_ACME_EMAIL}`. This plan
carries the same deployment *mechanism* forward (Docker Compose + Caddy on a single VPS, one-shot
migration container, health-gated service startup), but this new platform is a **separate product
codebase** and must not be deployed onto the same running containers/volumes as the existing
reference deployment, and must not reuse its Meta app, WABA, or database.

**Needed before the deployment milestone can start (not yet confirmed in this session):**
- Which VPS (provider/host, IP or hostname, OS, available resources) is "the existing VPS" — i.e.
  is it the same host currently running `cloudvision-whatsapp-saas`'s production stack, or a
  separate machine reserved for this platform?
- The domain(s)/subdomains this platform will use (must differ from
  `app.cloudvisionconsultancy.com` / `api.cloudvisionconsultancy.com` if co-located, to avoid Caddy
  vhost collisions and to keep the two products' TLS certs/DNS independent).
- Whether Postgres/Redis will be dedicated containers per product (recommended, matches the
  reference project's own per-project volume naming) or a shared managed instance.
- Secret delivery mechanism for this VPS (the reference project assumes operator-provided `.env` /
  Compose `${VAR:?}`; confirm whether this project should instead use a secret manager).

Once those are confirmed, the deployment runbook mirrors `cloudvision-whatsapp-saas`: provision
DNS → place `.env` with all `${VAR:?set VAR}`-required production secrets → `docker compose -f
docker-compose.production.yml config -q` → `docker compose -f docker-compose.production.yml up
--build -d` → confirm `migrate` completed successfully → confirm `/health/ready` on the API →
register the exact webhook callback URL and redirect URI in the Meta app → run the connection-health
and webhook-status scripts.

---

## 12. Implementation milestones

Ordered so each milestone is independently testable and nothing depends on a not-yet-hardened
durable-execution layer before that layer exists — this ordering is itself a direct response to the
WACRM audit's core finding that campaigns/automations were built before the durable
queue/outbox/DLQ foundation existed underneath them.

**Milestone 0 — Repo bootstrap**
Monorepo scaffold (`apps/`, `packages/`), tooling (TypeScript, ESLint, Prettier, Vitest), CI (lint,
typecheck, unit test, build — plus, unlike the reference project's current CI, add secret scanning
and dependency vulnerability scanning from the start per the WACRM audit's CI-gap finding, §2).

**Milestone 1 — Tenancy & auth foundation**
Prisma schema from §4.1 baseline; Supabase JWT verification; the four-guard request pipeline (§3.4);
seed script for a controlled first organization/company/owner; isolation test harness (§6) proven
against this milestone's tables before any further table is added.

**Milestone 2 — Meta Embedded Signup & connection lifecycle**
Full flow from §7; credential vault with dev provider locally, KMS-gated for production; connection
health check job; diagnostic scripts ported.

**Milestone 3 — Durable webhook inbox + minimal inbox UI**
Signature-verified, digest-deduped, transactionally-acked webhook ingestion (§8); worker-side
idempotent contact/conversation/message upsert with monotonic status transitions; WACRM-derived
inbox UI (§9) wired to real data for inbound viewing and one outbound template send — this is
intentionally the same "reviewer vertical slice" scope as `cloudvision-whatsapp-saas` Phase 3, proven
before expanding.

**Milestone 4 — Outbound messaging hardening + dead-letter queue**
Outbox-before-Meta-call pattern for all sends (not just template sends); DLQ table + replay path
(the concrete gap neither reference project has built yet, §8 point 6); rate limiting keyed by
tenant/company/connection (distributed, not in-memory — fixes WACRM's rate-limit finding, §15).

**Milestone 5 — Docker/Caddy production stack + first VPS deployment**
§10 Docker strategy fully wired; §11 deployment prerequisites confirmed with the user and executed;
production preflight script; first live deploy validated against a dedicated non-production Meta
test asset before any real customer WABA is connected (mirroring
`docs/PHASE_4_REAL_META_RUNBOOK.md`'s isolation discipline).

**Milestone 6 — Contacts, tags, notes, assignment**
Tenant-correct versions of WACRM's contact management UI (§2.2) with the composite-FK-corrected
schema additions from §4.2; assignment history tied to `CompanyMembership`.

**Milestone 7+ — Deferred product surface**
Pipelines/deals, broadcasts/campaigns, automations/flows, AI reply, media storage — each requires
its own durable-execution or private-storage foundation piece not yet built even in the reference
project; scope and sequence these only after Milestone 4's DLQ/outbox pattern is proven under real
webhook/send traffic, reusing WACRM's UI for each (§2.2/§2.3) but never its backend model.

---

## 13. Summary of what this plan deliberately does *not* do yet

Per the user's instruction, this document stops at planning. No package.json, schema file, API
route, or UI component has been created in `cloudvision-whatsapp-platform` as part of this task.
Both reference repositories (`cloudvision-whatsapp-saas`, `wacrm`) were only read, never modified.
