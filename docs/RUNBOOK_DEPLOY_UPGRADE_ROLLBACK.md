# Runbook — Deploy, Upgrade & Rollback

Target host: KVM2 VPS — 2 vCPU / 8 GB RAM / 100 GB NVMe.
**Nothing in this document has been executed. It describes the intended
process for the first deploy and every upgrade after it.**

---

## 1. Versioning

One version number covers the whole stack. All four images are built from the
same commit and deployed together — they share a database schema and an
internal contract, so mixing versions is not supported.

```
CLOUDVISION_VERSION=v1.0.0
  ├── cloudvision-api:v1.0.0
  ├── cloudvision-web:v1.0.0
  ├── cloudvision-worker:v1.0.0
  └── cloudvision-migrate:v1.0.0
```

`docker-compose.production.yml` resolves images from `CLOUDVISION_VERSION`
(overridable per-service via `CLOUDVISION_IMAGE_*`), so an upgrade is a
variable change plus a restart — and a rollback is the same in reverse.

### Release record
Keep one row per release, in the repo or your deploy log:

| Version | Date | Commit | Migrations at release | Notes |
|---|---|---|---|---|
| v1.0.0 | | `<sha>` | 19 (`20260909120100_phase2_dispatch_claims_and_replay`) | First production deploy |
| v1.1.0 | | | | |

The **migration count and latest migration name** matter as much as the
commit: rollback safety depends on knowing which schema a version expects.

### Build & tag
```bash
export CLOUDVISION_VERSION=v1.0.0
docker build -f infrastructure/docker/api.Dockerfile     -t cloudvision-api:$CLOUDVISION_VERSION .
docker build -f infrastructure/docker/worker.Dockerfile  -t cloudvision-worker:$CLOUDVISION_VERSION .
docker build -f infrastructure/docker/migrate.Dockerfile -t cloudvision-migrate:$CLOUDVISION_VERSION .
docker build -f infrastructure/docker/web.Dockerfile \
  --build-arg NEXT_PUBLIC_META_APP_ID="$META_APP_ID" \
  --build-arg NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID="$META_CONFIG_ID" \
  --build-arg NEXT_PUBLIC_META_GRAPH_API_VERSION="${META_GRAPH_API_VERSION:-v21.0}" \
  -t cloudvision-web:$CLOUDVISION_VERSION .
```

> **Never tag production `latest`.** A floating tag makes "which version is
> running?" unanswerable and rollback guesswork.

> **Build off-box.** A 2-vCPU VPS should not spend its cores compiling. Build
> on a workstation or CI, push to a registry (or `docker save`/`load`), then
> pull on the VPS.

---

## 2. Upgrade flow

```
BACKUP → PREFLIGHT → LOAD IMAGES → MIGRATE → SEED PLANS → START → HEALTH → SMOKE → GO LIVE
```

### 1. Backup (never skip)
```bash
BACKUP_ENCRYPTION_PASSPHRASE=... ./scripts/backup/backup-database.sh
./scripts/backup/list-backups.sh          # confirm it exists and verified
```
This backup is the rollback plan for anything the migration does. Record its
filename in the deploy log.

### 2. Preflight
```bash
./scripts/preflight.sh                    # must exit 0
```

### 3. Load the new images
```bash
export CLOUDVISION_VERSION=v1.1.0
docker compose -f docker-compose.production.yml pull   # or: docker load < images.tar
```

### 4. Migrate
```bash
docker compose -f docker-compose.production.yml run --rm migrate
```
Runs `prisma migrate deploy` and exits non-zero on failure. **Stop here if it
fails** — do not start the application against a half-migrated schema.

The currently running release keeps serving during steps 4 and 4b: migrations
are additive (§4), so the old API and worker work against the new schema.

### 4b. Seed the plan catalog (before starting the new API)
```bash
docker compose -f docker-compose.production.yml run --rm --no-deps api node packages/database/dist/seed-plans.js
```
Upserts the plan catalog by `code` from the new API image: prices, limits and
entitlements (`apiAccessEnabled`, `monthlyApiRequestLimit`, `webhooksEnabled`,
`webhookSubscriptionLimit`). Idempotent — safe to run on every upgrade; plan
ids, subscriptions, API keys and webhooks are untouched. It overwrites catalog
values for the seeded codes, so edit `packages/database/src/seed-plans.ts`
rather than the database for those plans.

**Must complete before step 5 on any release that adds a plan entitlement.**
A migration adds entitlement columns defaulted to *off*. If the new API starts
first, every workspace is treated as not entitled until the seed runs: webhook
events for messages received in that window are never created and are not
recovered later, and API keys are refused. Verified for the Step 6 upgrade: with
this order, 45/45 webhook events were delivered across migrate → seed → API
swap under live traffic; with the API started before the seed, events were lost.

`npm run seed:*` only works from a development checkout (it needs `tsx` and the
TypeScript sources). Production images contain the compiled seeds in
`packages/database/dist/`.

### 5. Start
```bash
docker compose -f docker-compose.production.yml up -d
```
This recreates api/worker/web on the new images (migrate re-runs as a no-op).
`depends_on` ordering already enforces: postgres healthy → migrate completed →
api healthy → web.

### 6. Health
```bash
docker compose -f docker-compose.production.yml ps        # all healthy
curl -fsS https://$CADDY_API_DOMAIN/health/ready          # API
docker compose -f docker-compose.production.yml exec worker \
  node -e "fetch('http://127.0.0.1:4200/health/ready').then(r=>process.exit(r.ok?0:1))"
```

### 7. Smoke test (manual, ~3 minutes)
- Sign in to the portal.
- Open **Inbox** — conversations load.
- Open **Contacts → a contact** (Contact 360) — details, tags, campaign
  history and conversation panel all render.
- Open **Templates** — the list loads and statuses are current.
- Send **one** template message to a test number and confirm it reaches
  `SENT`, then `DELIVERED` once the status webhook lands.
- Confirm an inbound reply appears in the Inbox (proves webhook ingest).
- `GET /admin/ops/dead-letter` as a Super Admin — queue depths sane, no
  unexpected failures.

### 8. Go live
Announce completion and record version, commit, migration count and backup
filename in the deploy log.

---

## 3. Rollback

> ### The rule that matters
> **Rolling back the application is easy. Rolling back the database is not.**
> They are separate decisions and must be made separately.

### 3a. Application-only rollback (the common case)
Safe whenever the new release's migrations are backward-compatible — which is
the standard this project holds itself to (§4).

```bash
export CLOUDVISION_VERSION=v1.0.0          # the previous release
docker compose -f docker-compose.production.yml up -d --no-deps api worker web
```

**Do not run migrations backwards.** The newer schema stays in place; the
older application ignores columns it does not know about. This works precisely
because migrations are additive.

Verify with the same health + smoke checks.

### 3b. Database rollback (last resort)
Only when a migration corrupted or destroyed data. **This loses every write
since the backup was taken.**

```bash
docker compose -f docker-compose.production.yml stop api worker web
BACKUP_ENCRYPTION_PASSPHRASE=... \
  ./scripts/backup/restore-database.sh <backup-file> "$POSTGRES_DB" --force
export CLOUDVISION_VERSION=v1.0.0
docker compose -f docker-compose.production.yml up -d
```

Requirements and consequences:
- the **credential encryption key current when that backup was taken** must be
  supplied, or every tenant's WhatsApp connection is undecryptable
  (`docs/RUNBOOK_KEY_RECOVERY.md`);
- inbound messages received since the backup are gone;
- campaigns that were mid-send resume from the restored state — the Phase 2
  recovery sweep restarts their chains, and already-`SENT` recipients are not
  re-sent, but recipients whose `SENT` write is not in the backup **will be
  sent again**.

Declare an incident before doing this.

---

## 4. Migration safety rules

These are what make §3a possible. Every future migration must follow them.

**Always safe (expand):**
- add a nullable column, or one with a default
- add a table, index or constraint that no existing row violates
- add an enum value (in its own migration — Postgres requires the value to be
  committed before use; see `20260909120000_phase2_enum_values`)

**Never in a single release (contract):**
- drop or rename a column or table
- narrow a type, or add `NOT NULL` without a backfill
- remove an enum value

**Removing something takes two releases:**
1. **Release N** — stop reading/writing it in code. Deploy. The column still
   exists, so rolling back to N-1 still works.
2. **Release N+1** — drop it, once N is confirmed stable and no rollback to
   N-1 is contemplated.

**On large tables**, plain `CREATE INDEX` takes a write-blocking lock. Prisma
does not emit `CONCURRENTLY`, so hand-write the SQL for indexes on
`messages`, `contacts` or `campaign_recipients` once they are large.

> Phase 2's migrations were deliberately built this way: all columns nullable
> or defaulted, enum values split into their own migration, and no drops. A
> v1.0.0 → v1.1.0 → v1.0.0 round trip is therefore application-only.

---

## 5. First deploy (differs from an upgrade)

1. Provision the VPS; install Docker Engine + Compose v2.
2. Point `CADDY_WEB_DOMAIN` and `CADDY_API_DOMAIN` A/AAAA records at it.
3. Create `/opt/cloudvision/.env`, `chmod 600`, owned by the deploy user, with
   every variable the preflight requires. **Generate fresh secrets — never
   reuse a development value.**
4. Escrow `CREDENTIAL_ENCRYPTION_KEY` and `BACKUP_ENCRYPTION_PASSPHRASE` in
   two independent places, neither on the VPS.
5. `./scripts/preflight.sh` → must exit 0.
6. Create the schema and plan catalog before anything serves traffic:
   ```bash
   docker compose -f docker-compose.production.yml up -d postgres redis
   docker compose -f docker-compose.production.yml run --rm migrate
   docker compose -f docker-compose.production.yml run --rm --no-deps api node packages/database/dist/seed-plans.js
   ```
7. `docker compose -f docker-compose.production.yml up -d`
8. Watch Caddy obtain certificates: `docker compose logs -f caddy`.
9. Register the webhook callback `https://$CADDY_API_DOMAIN/webhooks/meta/whatsapp`
   in the Meta app, using `META_WEBHOOK_VERIFY_TOKEN`.
10. Seed the first Super Admin (from the API image; do not put the password in
    shell history on a shared host):
    ```bash
    docker compose -f docker-compose.production.yml run --rm --no-deps \
      -e SUPER_ADMIN_EMAIL=... -e SUPER_ADMIN_PASSWORD=... \
      api node packages/database/dist/seed-super-admin.js
    ```
11. **Run `./scripts/backup/backup-database.sh` once and confirm it succeeds
    on Linux** — this is an outstanding verification gate (see
    `RUNBOOK_BACKUP_RESTORE.md` §8).
12. Schedule the nightly backup and weekly restore rehearsal.
13. Complete the §2.7 smoke test.

---

## 6. Post-deploy monitoring thresholds

| Signal | Where | Investigate at |
|---|---|---|
| API `/health/ready` | Caddy/uptime check | any non-200 |
| Worker `/health/ready` | Compose healthcheck | `degraded` for > 2 min |
| Campaign queue `failed` | `GET /admin/ops/dead-letter` | any sustained growth |
| Webhook `ABANDONED` | `GET /admin/ops/webhook-events?status=ABANDONED` | > 0 |
| Container restarts | `docker compose ps` | more than 1/hour |
| Disk | `df -h` | > 70% used |
| RAM | `free -m` | < 1 GB available |
| Postgres size | `pg_database_size` | see capacity notes — `meta_webhook_events` grows fastest |
| Backup job | exit code | any non-zero |
