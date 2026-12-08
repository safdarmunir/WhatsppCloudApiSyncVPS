# Runbook — Backup & Restore

Covers the tooling in `scripts/backup/`. Read
`docs/RUNBOOK_KEY_RECOVERY.md` alongside this: a database backup without the
credential encryption key is only a partial backup.

---

## 1. What is backed up

| Artifact | Tool | Notes |
|---|---|---|
| PostgreSQL (all application data) | `backup-database.sh` | `pg_dump` custom format, compressed then encrypted |
| `CREDENTIAL_ENCRYPTION_KEY` | **manual, out of band** | See `RUNBOOK_KEY_RECOVERY.md`. Not covered by these scripts by design |
| Redis | **not backed up** | Deliberate — see §7 |
| Uploaded media | **nothing to back up** | Media streams through to Meta and is re-fetched by `mediaId`; nothing is stored locally |

---

## 2. Configuration

All via environment. Nothing is hardcoded and no credential lives in the repo.

| Variable | Default | Purpose |
|---|---|---|
| `BACKUP_ENCRYPTION_PASSPHRASE` | *(required)* | Encrypts the dump. **Store separately from the backups.** |
| `BACKUP_DIR` | `<repo>/backups` | Local staging directory (git- and docker-ignored) |
| `BACKUP_RETENTION_DAYS` | `14` | Local retention; pruning runs only after a verified backup |
| `BACKUP_REMOTE_CMD` | *(unset)* | Offsite copy template; `{{FILE}}` is replaced with the path |
| `BACKUP_COMPOSE_FILE` | `docker-compose.production.yml` | Compose project holding Postgres |
| `BACKUP_PG_SERVICE` | `postgres` | Service name |
| `BACKUP_PBKDF2_ITER` | `200000` | Key-derivation cost |
| `POSTGRES_USER` / `POSTGRES_DB` | *(required)* | Same values Compose uses |

### Offsite examples
```bash
BACKUP_REMOTE_CMD='rclone copy {{FILE}} b2:cloudvision-backups/'
BACKUP_REMOTE_CMD='aws s3 cp {{FILE}} s3://cloudvision-backups/'
BACKUP_REMOTE_CMD='scp {{FILE}} backups@offsite.example:/srv/cloudvision/'
```
Credentials stay in the operator's own tooling (`rclone.conf`, AWS profile, ssh
agent) — never in this repository.

> **A backup that only exists on the host it protects is not a backup.** The
> script warns loudly when `BACKUP_REMOTE_CMD` is unset, and exits non-zero if
> a configured offsite copy fails.

---

## 3. Format and why

```
pg_dump --format=custom --compress=9   →   openssl AES-256-CBC (PBKDF2, salted)
```

- **Custom format** so `pg_restore` can list, filter and parallelise a restore.
- **Compress before encrypt** — encrypted bytes are incompressible, so the
  reverse order would produce a much larger artifact.
- **AES-256-CBC + PBKDF2** via `openssl`, which is present on any Docker host
  and needs no keyring state. The passphrase is passed as `-pass env:VAR`,
  never on a command line (command lines are world-readable via `ps`).
- Each backup gets a `.meta.json` sidecar (size, sha256, timestamp, format).
  It contains **no** secret material, so `list-backups.sh` needs no passphrase.

> **Transient plaintext:** the dump is written to `${BACKUP_DIR}/.staging`
> (mode 0700) before encryption and deleted immediately after. Put
> `BACKUP_DIR` on an encrypted volume.

---

## 4. Daily use

```bash
# take a backup (verifies + copies offsite + prunes)
BACKUP_ENCRYPTION_PASSPHRASE=... ./scripts/backup/backup-database.sh

# what do we have?
./scripts/backup/list-backups.sh

# is a specific backup trustworthy?
BACKUP_ENCRYPTION_PASSPHRASE=... ./scripts/backup/verify-backup.sh <file>

# rehearse a restore safely (throwaway DB, destroyed afterwards)
BACKUP_ENCRYPTION_PASSPHRASE=... ./scripts/backup/test-restore.sh

# real restore into a named database
BACKUP_ENCRYPTION_PASSPHRASE=... ./scripts/backup/restore-database.sh <file> <db> [--force]
```

### Scheduling (systemd timer preferred over cron — better logging)
```
nightly 02:30   backup-database.sh     # verified + offsite + pruned
weekly  Sun 03:30  test-restore.sh     # proves the chain still restores
```
Both exit non-zero on failure; wire that to your alerting. **A backup job that
fails silently is the most common way backups turn out not to exist.**

---

## 5. Restoring for real

1. **Stop the writers** so nothing races the restore:
   `docker compose -f docker-compose.production.yml stop api worker`
2. Restore: `./scripts/backup/restore-database.sh <file> <db> --force`
   (prompts for the database name; `--clean --if-exists` drops and recreates
   objects; `--exit-on-error` refuses a partial restore).
3. **Apply migrations** if the running image is newer than the backup:
   `docker compose -f docker-compose.production.yml run --rm migrate`
4. Supply the **matching** `CREDENTIAL_ENCRYPTION_KEY` for that backup's era.
5. `./scripts/preflight.sh`, then start `api` and `worker`.
6. Smoke test: log in, open Inbox, send one template message.

---

## 6. RPO / RTO

| | Value | Determined by |
|---|---|---|
| **RPO** | ≤ 24 h (nightly) | Backup frequency. Tighten by running more often; WAL archiving would be needed for minutes-level RPO and is **not** implemented. |
| **RTO** | ~15–30 min | Restore of a small database plus migrations and a smoke test. Dominated by transfer time if the backup must be pulled from offsite. |

Losing `CREDENTIAL_ENCRYPTION_KEY` changes the picture entirely — see
`RUNBOOK_KEY_RECOVERY.md` §4.3.

---

## 7. Why Redis is not backed up

Redis holds BullMQ state only: queued/delayed campaign ticks and the two
repeatable maintenance schedules. It is configured with AOF persistence, so a
clean restart loses nothing.

Losing the Redis volume entirely is **recoverable by design** (Phase 2):
- `Campaign.dispatchRunId` and `lastTickAt` live in Postgres, and the recovery
  sweep re-enqueues any `QUEUED`/`RUNNING` campaign whose chain has gone quiet;
- webhook events are persisted in `meta_webhook_events` with their own replay
  sweep.

The schedules re-register on API boot. So a Redis loss costs at most a minute
of dispatch latency, not data. **Backing it up would add risk (stale jobs
resurrected out of order) without adding recovery value.**

---

## 8. Verification status (as tested in this repository)

| Step | Status | Evidence |
|---|---|---|
| `list-backups.sh` | **PASS** | Listed a real artifact with size/timestamp/sha256 |
| `verify-backup.sh` | **PASS** | checksum OK → decrypt OK (7,407,649 B) → 257 TOC entries → all 15 expected tables |
| `test-restore.sh` | **PASS** | Restored into a throwaway DB: 21/21 tables, **19/19 migrations**, 6322 users / 1450 messages / 1010 campaigns / 3601 contacts restored, 0 orphaned rows, DB destroyed afterwards |
| `backup-database.sh` (end-to-end) | **NOT VERIFIED on Windows** | See below |

> ### Known gap — must be validated on the Linux target
>
> `backup-database.sh` could not be run to completion under **Git Bash on
> Windows**: `docker compose exec … pg_dump` hangs when invoked from within
> that script, although every individual operation it performs (including the
> identical call from an equivalent script) completes in seconds. The script
> correctly detects the stall and refuses to write a bogus artifact.
>
> This is an MSYS/Docker-CLI interaction, not a logic defect — the artifact
> used for the passing verify/restore tests above was produced with the exact
> same command sequence.
>
> **Before relying on backups in production, run `backup-database.sh` once on
> the Linux VPS and confirm it produces a verified artifact.** This is listed
> as a deployment gate, not a completed item.
