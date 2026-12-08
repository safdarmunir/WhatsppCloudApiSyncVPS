# Milestone 1 — Foundation

**Status:** Implemented and validated locally. No real Meta assets connected, no messages sent, no
deployment performed. This document describes what exists in this repository today.

## 1. Architecture

This milestone implements the tenant-safe foundation described in `docs/AUDIT_AND_BUILD_PLAN.md`,
with one deliberate deviation recorded below.

```mermaid
flowchart LR
  Browser["Browser<br/>HttpOnly session cookie only"] -->|"same-origin"| Web["Next.js web (BFF)<br/>port 3100"]
  Web -->|"server-to-server, cookie forwarded"| API["NestJS API<br/>port 4100"]
  API -->|"tenant-scoped Prisma queries"| DB["PostgreSQL"]
  API -->|"decrypt only inside backend"| Enc["Credential encryption provider"]
  Worker["BullMQ worker"] -->|"tenant-scoped Prisma queries"| DB
  Redis["Redis"] --- Worker
  API --- Redis
```

- **Browser → Web**: the browser only ever talks to `http://localhost:3100`. It holds an HttpOnly,
  `SameSite=Lax` session cookie and never sees a database credential, an encryption key, or a
  WhatsApp access token.
- **Web → API (BFF proxy)**: client-side code (login form, logout, workspace switcher, WhatsApp
  manual-setup form) calls `apps/web/src/app/api/backend/[...path]/route.ts`, a catch-all Next.js
  Route Handler that forwards the request to the API server-to-server, relays `Set-Cookie` back to
  the browser, and rejects any mutating request (`POST`/`PUT`/`PATCH`/`DELETE`) whose `Origin` header
  does not exactly match `WEB_ORIGIN`.
- **Web → API (direct server-side)**: Server Components (layouts/pages) call
  `apps/web/src/lib/server-api.ts`, which reads the incoming request's cookies via `next/headers` and
  fetches the API directly at `API_INTERNAL_URL` — no proxy hop needed for SSR reads.
- **API**: NestJS, guarded by a four-stage pipeline (see §4).
- **Worker**: a BullMQ worker connected to Redis. It has no business processors registered yet — see
  §12 known limitations.

### Deviation from the audit plan: authentication provider

`docs/AUDIT_AND_BUILD_PLAN.md` recommended Supabase Auth, matching the `cloudvision-whatsapp-saas`
reference project. Before starting Milestone 1, the user was asked whether a Supabase project would
be provisioned; the answer was **no** — use fully self-contained auth instead, so the platform is
runnable end-to-end with nothing but Docker. This milestone therefore implements:

- Users with `scrypt`-hashed passwords (Node's built-in `crypto.scrypt`, no native module
  compilation required — see `packages/shared/src/password.ts`).
- Opaque, random session tokens (`packages/shared/src/session-token.ts`). Only the SHA-256 hash of
  the token is stored (`Session.tokenHash`); the raw token exists only in the cookie.
- A `Session` row per login, with `expiresAt`, `revokedAt`, and — critically — the request's
  **derived tenant context** (`activeOrganizationId`/`activeCompanyId`), set only by the
  workspace-select endpoint.

This can be swapped for Supabase Auth later behind the same `AuthenticatedIdentity` /
`RequestActor` interface (`packages/shared/src/tenant.ts`) without touching tenancy, RBAC, or the
WhatsApp connection domain.

## 2. Folder structure

```
cloudvision-whatsapp-platform/
├── apps/
│   ├── api/          NestJS — auth, tenant/workspace, WhatsApp connection, team, health
│   │   ├── src/
│   │   └── test/     Integration tests (real Postgres, supertest, in-process Nest app)
│   ├── worker/        BullMQ worker skeleton
│   └── web/            Next.js App Router — BFF, WACRM-derived UI
├── packages/
│   ├── database/      Prisma schema, migrations, reviewer seed script
│   ├── shared/         Roles/permissions (RBAC), tenant types, zod schemas, encryption, password/session hashing
│   └── ui/              WACRM-style design system: sidebar, header, workspace switcher, primitives
├── infrastructure/
│   └── docker/          api/worker/web/migrate Dockerfiles
├── docker-compose.yml   One Compose project: postgres, redis, migrate, api, worker, web
├── docs/
│   ├── AUDIT_AND_BUILD_PLAN.md   (Milestone 0 — approved plan)
│   └── MILESTONE_1_FOUNDATION.md (this file)
└── .env.example
```

## 3. Environment variables

See `.env.example` for the authoritative list. Summary:

| Variable | Purpose |
|---|---|
| `WEB_PORT` / `API_PORT` | `3100` / `4100` — chosen to avoid colliding with the local WACRM reference project |
| `API_INTERNAL_URL` | Server-to-server URL the web BFF proxy uses to reach the API. Never sent to the browser. |
| `WEB_ORIGIN` | The exact origin the BFF proxy accepts mutating requests from |
| `DATABASE_URL` / `DIRECT_DATABASE_URL` | Prisma connection strings |
| `TEST_DATABASE_URL` | Dedicated integration-test database. **Never** falls back to `DATABASE_URL`. |
| `REDIS_URL` | Redis connection string (BullMQ) |
| `SESSION_COOKIE_NAME` / `SESSION_TTL_HOURS` | Session cookie name and lifetime |
| `CREDENTIAL_ENCRYPTION_PROVIDER` | `development` \| `env-key` \| `kms` — see §7.1 |
| `CREDENTIAL_ENCRYPTION_KEY` | Base64, exactly 32 bytes. Required by both `development` and `env-key`. |
| `REVIEWER_EMAIL` / `REVIEWER_PASSWORD` / `REVIEWER_ORGANIZATION_NAME` / `REVIEWER_COMPANY_NAME` | Consumed by the idempotent reviewer seed |

Environment validation is fail-fast: `apps/api/src/env.ts` and `apps/worker/src/env.ts` use zod
schemas that throw a single error listing every missing/invalid variable at boot, before any HTTP
listener starts. Production is refused from silently running with the `development` encryption
provider (`NODE_ENV=production` + `CREDENTIAL_ENCRYPTION_PROVIDER=development` is a hard error);
`env-key` is accepted in production (see §7.1).

### 3.1 Credential encryption providers

Three values for `CREDENTIAL_ENCRYPTION_PROVIDER` (`packages/shared/src/encryption.ts`,
`apps/api/src/env.ts`):

| Provider | Allowed in production? | Notes |
|---|---|---|
| `development` | **No** — hard-rejected when `NODE_ENV=production` | Local/dev only. Same crypto as `env-key`; the separate name makes "not for production" explicit at the type level. |
| `env-key` | **Yes** | Production-ready today. AES-256-GCM, a fresh random 12-byte IV per encryption, an authentication tag, and a versioned payload — backed by one static key from `CREDENTIAL_ENCRYPTION_KEY`. **Not** a KMS/envelope-encryption integration: no per-credential data key, no managed rotation, no cloud-side audit trail. |
| `kms` | Selecting it throws | Interface stub only — `createCredentialEncryptionProvider` explicitly refuses to silently fall back to anything insecure. A real implementation must satisfy `CredentialEncryptionProvider` and requires no other application-code change to adopt; `keyVersion` on each payload lets old (`env-key`) and new (`kms`) ciphertext coexist during a migration. |

Both `development` and `env-key` encrypt with AES-256-GCM, binding ciphertext to
`(companyId, connectionId, purpose)` via associated data so a ciphertext copied to another row,
company, or field fails to decrypt. `decrypt()` validates payload shape (algorithm, schema version,
presence and base64-ness of `ciphertext`/`iv`/`authTag`, correct IV/tag lengths) before ever calling
into `node:crypto`, and returns one generic error for both a wrong key and a tampered payload —
never leaking cipher internals. Plaintext, keys, tokens, and decrypted values are never logged
anywhere in this path.

## 4. Local setup

```powershell
Copy-Item .env.example .env
# Edit .env: set POSTGRES_PASSWORD, generate CREDENTIAL_ENCRYPTION_KEY, set REVIEWER_* values.
# Generate a key:
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"

npm install
docker compose up -d postgres redis

# Create the local dev + isolation-test databases (first time only):
docker exec <postgres-container> psql -U <user> -d <db> -c "CREATE DATABASE <db>_test;"

npm run build --workspace @cloudvision/shared
npm run prisma:generate
npm run prisma:migrate:dev   # first run only, or after schema changes
npm run seed:reviewer

# Three terminals:
npm run dev:api
npm run dev:worker
npm run dev:web
```

Web: `http://localhost:3100` · API: `http://127.0.0.1:4100` · API liveness: `/health/live` ·
API readiness (Postgres + Redis): `/health/ready`.

> Rebuild `packages/shared` and `packages/database` (`npm run build --workspace ...`) after changing
> either package — apps resolve them via their compiled `dist/`, not live TypeScript, for both dev
> and production runs (see §12).

## 5. Docker commands

One Compose project, `cloudvision-whatsapp-platform`, defined entirely in `docker-compose.yml` — no
separate dev/real-meta/production compose files exist in this milestone.

```powershell
docker compose config -q                    # validate
docker compose up -d postgres redis          # infra only, for host-run dev/tests
docker compose up -d --build                 # full stack: postgres, redis, migrate, api, worker, web
docker compose ps
docker compose logs -f api
docker compose down                          # stop (add -v to also drop volumes)
```

Port/exposure policy:
- `web` → `127.0.0.1:3100`, `api` → `127.0.0.1:4100` (loopback only, never `0.0.0.0`).
- `postgres` → `127.0.0.1:5432`, `redis` → `127.0.0.1:6379` — also loopback-only. They are **not**
  reachable from the network, but remain reachable from the host for `npm run dev`/`npm test`
  without entering a container, which the instruction "not publicly exposed" is read to permit.
- `migrate` is a one-shot service; `api`/`worker` start only after it completes successfully
  (`service_completed_successfully`).
- All persistent state lives in the named volumes `cloudvision-postgres` / `cloudvision-redis`.
- `restart: unless-stopped` on every long-running service; `migrate` is `restart: "no"` (it is meant
  to run once per deploy, not loop).

## 6. Migrations

Prisma migrate, not Supabase CLI migrations (this platform does not use Supabase at all — see §1).

```powershell
npm run prisma:migrate:dev --workspace @cloudvision/database    # authors + applies a new migration
npm run prisma:migrate:deploy --workspace @cloudvision/database  # applies existing migrations (CI/production/Docker `migrate` service)
```

One migration exists so far: `20260730184950_init`, generated directly from
`packages/database/prisma/schema.prisma`.

## 7. Reviewer seed

```powershell
npm run seed:reviewer
```

Idempotent: upserts (never duplicates) one `User`, one `Organization`, one `Company`, an
`ORGANIZATION_OWNER` `OrganizationMembership` and matching `CompanyMembership`, and a
`WorkspacePreference` pointing at that company — verified by an automated test that runs the command
twice and asserts exactly one row of each kind exists afterward (`apps/api/test/reviewer-seed.test.ts`).
Requires `REVIEWER_EMAIL`, `REVIEWER_PASSWORD` (≥ 8 characters), `REVIEWER_ORGANIZATION_NAME`,
`REVIEWER_COMPANY_NAME`.

## 8. Login instructions

1. Open `http://localhost:3100` (redirects to `/login` when unauthenticated).
2. Sign in with the reviewer credentials from `.env`.
3. You land on `/dashboard` with the reviewer's workspace already selected (the seed sets a
   `WorkspacePreference`, and login re-validates it against live membership before trusting it).
4. Use the workspace switcher in the sidebar to change company context at any time; the "Logout"
   entry at the bottom of the sidebar ends the session everywhere it's referenced (dropdown and the
   dedicated sidebar action).

Disabled by default: there is no public self-registration route. New users can only be created via
the reviewer seed script or (in a future milestone) an invitation flow.

## 9. Tenant model

`User` → `OrganizationMembership` → `Organization` → `Company` → `CompanyMembership` (+
`CompanyMembershipPermission` overrides), plus a `PlatformAdministrator` table for platform-wide
super-users. Every tenant-owned row carries `organizationId` (+ `companyId` where applicable), and
every foreign key to a tenant-owned parent is a **composite** key
(`(organizationId, companyId, parentId)`) — Postgres itself rejects a row that references a parent
belonging to another tenant.

**Tenant context is never trusted from client input**, except in exactly one place:
`POST /workspaces/select`, which re-validates the caller's real membership before writing
`Session.activeOrganizationId`/`activeCompanyId`. Every other route derives its tenant purely from
the session (`SessionGuard` re-resolves the role fresh on every request — see §10 — so a revoked
membership takes effect immediately, not at next login).

Effective-role resolution (`apps/api/src/common/tenant-resolution.ts`), in order:
1. `PlatformAdministrator` row for the user → `PLATFORM_OWNER` everywhere.
2. An `ACTIVE` `OrganizationMembership` with role `ORGANIZATION_OWNER` in that organization →
   `ORGANIZATION_OWNER` for **every** company in that organization, even one with no explicit
   `CompanyMembership` row.
3. An `ACTIVE` `CompanyMembership` for that exact `(organizationId, companyId, userId)` → its role.
4. Otherwise: no access (`403`/`null` tenant).

## 10. Permission model

Six roles, ranked (`packages/shared/src/roles.ts`):

`PLATFORM_OWNER` (100) > `ORGANIZATION_OWNER` (80) > `COMPANY_ADMIN` (60) > `MANAGER` (40) >
`AGENT` (20) > `VIEWER` (0).

Permissions are a fixed string set with a minimum-role requirement, resolvable with per-membership
`ALLOW`/`DENY` overrides (`CompanyMembershipPermission`) (`packages/shared/src/permissions.ts`):

| Permission | Minimum role |
|---|---|
| `workspace:switch` | VIEWER |
| `whatsapp:view_connection` | VIEWER |
| `whatsapp:manual_setup` | COMPANY_ADMIN |
| `whatsapp:embedded_signup` | COMPANY_ADMIN |
| `team:view` | VIEWER |
| `team:manage` | COMPANY_ADMIN |

Enforced server-side by a four-guard pipeline on every tenant-scoped route:
`SessionGuard` (valid session) → `TenantRequiredGuard` (a workspace is selected) → `PermissionGuard`
(declarative `@RequirePermission(...)`, checked **before** the handler body runs — before any
credential read or external call). The frontend also computes `canManage` server-side (in the
WhatsApp Integration page's Server Component) purely to decide what to render; it is not the
authorization boundary — the API re-checks independently, and a client-side bypass changes nothing.

## 11. WhatsApp Integration page

`/settings/integrations/whatsapp`, backed by `WhatsAppConnectionService`
(`apps/api/src/whatsapp/whatsapp-connection.service.ts`) — the single shared service contract both
connection methods use, backed by one `WhatsAppConnection` model (`connectionMethod: MANUAL |
EMBEDDED_SIGNUP`, one row per company, enforced by a unique `(organizationId, companyId)` constraint).

**Connect with Meta** (primary, recommended): a disabled button and a plain status message,
literally `"Not configured yet. Embedded Signup arrives in a later milestone."`, returned by
`GET /whatsapp/connection/embedded-signup`. Nothing about a connection is faked here — the endpoint
and button exist so the future Embedded Signup milestone has a slot to fill in, per
`docs/AUDIT_AND_BUILD_PLAN.md` §7.

**Advanced manual setup** (secondary): always rendered as a page section, but the actual form is
only rendered for `COMPANY_ADMIN`+ (computed server-side from the real session role — see §10);
everyone else sees a plain permission notice instead of the form. Fields: Phone Number ID, WABA ID,
Permanent Access Token, Webhook Verify Token, optional 6-digit two-step-verification PIN. Actions:
**Verify credentials** (calls the real WhatsApp Cloud Graph API phone-number lookup with the
submitted, not-yet-saved credentials — a genuine read-only check, not a simulated success),
**Save connection**, **Check connection** (re-verifies the already-saved, decrypted-server-side
credentials and updates status/quality/display name), **Reconnect** (resets status to `VERIFYING`
so the form can be resubmitted).

Security properties, each covered by an automated test in `apps/api/test/whatsapp-connection.test.ts`:
- Credentials are submitted only to the backend (`/api/backend/whatsapp/connection/*` → API), never
  written to `localStorage`/`sessionStorage` — they live only in transient React state and are
  cleared from that state immediately after a successful save.
- The access token and webhook verify token are **never** returned by any API response, at save or
  at read time — only a boolean `hasAccessToken` and a masked hint (`packages/shared/src/whatsapp-connection.ts:maskToken`,
  computed once at write time so no future read needs to decrypt anything just to render a hint).
- Manual setup (verify/save/check/reconnect) requires `whatsapp:manual_setup`
  (`COMPANY_ADMIN`+); `VIEWER`/`AGENT`/`MANAGER` get `403` from the API regardless of what the
  browser sends.
- Tokens are AES-256-GCM encrypted before the `INSERT`/`UPDATE` ever reaches Postgres
  (`packages/shared/src/encryption.ts`), with the ciphertext bound via associated data to the exact
  `(companyId, connectionId, purpose)` tuple — a ciphertext copied to another row, company, or field
  fails to decrypt.
- No credential material is ever logged (`meta-graph-client.ts` and the connection service pass
  tokens only in `Authorization` headers / encryption calls, never to `console.*`).

## 12. Future Embedded Signup integration point

`WhatsAppConnectionService.getEmbeddedSignupAvailability()` and the `EMBEDDED_SIGNUP` value of
`WhatsAppConnectionMethod` are the seam. A future milestone implements the flow described in
`docs/AUDIT_AND_BUILD_PLAN.md` §7 (signed state, Facebook Login for Business, server-side code
exchange, WABA/phone discovery, webhook subscription) and calls the **same**
`saveManualConnection`-sibling path into the **same** `WhatsAppConnection` row/table — no new model,
no second token-storage system, no duplicated authorization logic.

## 13. Known limitations

- **No real Meta assets connected, no messages sent.** "Verify credentials" and "Check connection"
  do make a genuine outbound call to the WhatsApp Cloud Graph API, but no dedicated test WABA/number
  was used in this milestone — expect those calls to fail against placeholder credentials, which is
  correct behavior (an honest failure, not a faked success).
- **No theme toggle.** The sidebar is deliberately, permanently dark (matching the "dark WACRM-style
  sidebar" requirement); the rest of the app is a single light theme. WACRM's light/dark toggle was
  not ported in this milestone to keep scope bounded — CSS variables are structured so one could be
  added later without a redesign.
- **Inbox, Contacts, and Templates are empty-state only.** No backend model exists yet for messages,
  contacts, or templates — these are Milestone 3/6/7 concerns per `docs/AUDIT_AND_BUILD_PLAN.md`.
- **`apps/worker` has no business processors.** It connects to Redis and runs a placeholder BullMQ
  queue (`platform-maintenance`) proving the infrastructure works; durable webhook/outbound
  processing is Milestone 3/4.
- **No dead-letter queue, no distributed rate limiting, no audit-log UI.** `AuditEvent` rows are
  written for login-relevant and WhatsApp-connection actions, but there is no admin surface to browse
  them yet, and Postgres does not yet enforce append-only-ness with a trigger (planned; tracked as a
  gap, not implemented this milestone).
- **`CREDENTIAL_ENCRYPTION_PROVIDER=env-key` is a single static key, not a KMS.** It is
  production-allowed (AES-256-GCM, authenticated, versioned payloads — see §3.1) but has no per-credential
  data key, no managed rotation, and no cloud-side audit trail. `kms` remains an interface stub that
  throws a clear "not implemented" error rather than silently falling back to anything insecure — a
  real KMS provider must be implemented against the same `CredentialEncryptionProvider` interface to
  move beyond `env-key`.
- **Packages must be rebuilt after changes.** `packages/shared` and `packages/database` ship a
  compiled `dist/` that apps import at runtime (type-checking always uses live `.ts` source via the
  `types` condition, so `tsc --noEmit` needs no build step, but `npm run dev`/Docker images do).
  Forgetting to rebuild after editing either package will run stale code, not a compile error.
- **No MFA, no password-reset flow, no email verification.** Matches the audit plan's explicitly
  deferred hardening items for this milestone.
- **Self-contained auth, not Supabase.** See §1 "Deviation from the audit plan" — a considered,
  user-approved substitution for this milestone, reversible behind the existing
  `AuthenticatedIdentity` interface.
