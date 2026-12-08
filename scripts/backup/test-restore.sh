#!/usr/bin/env bash
#
# Rehearses a full restore into a THROWAWAY database, verifies it, then
# destroys it. This is the check that turns "we have backups" into "we have
# backups we can restore" — the only version of that claim worth anything.
#
#   BACKUP_ENCRYPTION_PASSPHRASE=... ./scripts/backup/test-restore.sh [backup-file]
#
# With no argument it rehearses the most recent backup.
#
# SAFETY: the target database name is generated with a timestamp + random
# suffix and is dropped at the end (including on failure). It never touches
# $POSTGRES_DB, and the restore is read-only with respect to every existing
# database.
#
# Intended to run on a schedule (weekly) alongside the nightly backup, so a
# silently-broken backup chain is found in a rehearsal rather than an incident.

set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_cmd docker
require_cmd openssl
require_passphrase
require_pg_env

TARGET_FILE="${1:-}"
if [ -z "$TARGET_FILE" ]; then
  TARGET_FILE="$(ls -1t "${BACKUP_DIR}"/*."${BACKUP_FILE_EXT}" 2>/dev/null | head -1 || true)"
  [ -n "$TARGET_FILE" ] || fail "no backups found in ${BACKUP_DIR}"
fi
[ -f "$TARGET_FILE" ] || fail "no such backup file: $TARGET_FILE"

SCRATCH_DB="cloudvision_restoretest_$(date -u +%Y%m%d%H%M%S)_$$"

drop_scratch() {
  # Runs on every exit path so a failed rehearsal cannot leave a stray
  # database consuming disk on the production host.
  log "destroying throwaway database '${SCRATCH_DB}'"
  pg_exec psql --username "$POSTGRES_USER" --dbname postgres -q \
    -c "DROP DATABASE IF EXISTS \"${SCRATCH_DB}\" WITH (FORCE);" >/dev/null 2>&1 || true
}
trap drop_scratch EXIT

echo "==========================================================="
echo " RESTORE REHEARSAL"
echo "   backup : $(basename "$TARGET_FILE")"
echo "   target : ${SCRATCH_DB} (throwaway)"
echo "==========================================================="

# --- 1. verify the artifact ---------------------------------------------
log "STEP 1/5 verify backup artifact"
"$(dirname "${BASH_SOURCE[0]}")/verify-backup.sh" "$TARGET_FILE"

# --- 2. restore into the throwaway database ------------------------------
log "STEP 2/5 create + restore into throwaway database"
pg_exec psql --username "$POSTGRES_USER" --dbname postgres -q -v ON_ERROR_STOP=1 \
  -c "CREATE DATABASE \"${SCRATCH_DB}\";" >/dev/null

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"; container_cleanup; drop_scratch' EXIT
PLAIN="${TMP_DIR}/restore.dump"
decrypt_stream < "$TARGET_FILE" > "$PLAIN"

# Copy in so pg_restore gets a seekable archive (see lib.sh).
container_push "$PLAIN"
if ! pg_exec pg_restore \
      --username "$POSTGRES_USER" \
      --dbname "$SCRATCH_DB" \
      --no-owner --no-privileges \
      --exit-on-error \
      "$CONTAINER_STAGE"; then
  fail "pg_restore failed — this backup is NOT restorable."
fi
log "restore completed without errors"

# --- 3. schema sanity: required tables ------------------------------------
log "STEP 3/5 verify required tables exist"
REQUIRED_TABLES=(
  users organizations companies company_memberships organization_memberships sessions
  contacts groups contact_groups conversations messages
  whatsapp_connections whatsapp_templates
  campaigns campaign_recipients campaign_settings
  meta_webhook_events plans workspace_subscriptions audit_events
  onboarding_progress
)
MISSING=()
for TABLE in "${REQUIRED_TABLES[@]}"; do
  PRESENT="$(pg_exec psql --username "$POSTGRES_USER" --dbname "$SCRATCH_DB" -tAc \
    "SELECT to_regclass('public.${TABLE}') IS NOT NULL;" | tr -d '[:space:]')"
  [ "$PRESENT" = "t" ] || MISSING+=("$TABLE")
done
[ "${#MISSING[@]}" -eq 0 ] || fail "restored database is missing table(s): ${MISSING[*]}"
log "all ${#REQUIRED_TABLES[@]} required tables present"

# --- 4. Prisma migration state -------------------------------------------
# The restored dump carries _prisma_migrations, so the restored database must
# report the same applied-migration set the code expects. A restore that
# lands on an older schema than the running image is a silent outage.
log "STEP 4/5 verify Prisma migration state"
APPLIED="$(pg_exec psql --username "$POSTGRES_USER" --dbname "$SCRATCH_DB" -tAc \
  "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;" \
  | tr -d '[:space:]')"
EXPECTED="$(find "${REPO_ROOT}/packages/database/prisma/migrations" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d '[:space:]')"
log "restored database reports ${APPLIED} applied migration(s); repository defines ${EXPECTED}"
if [ "$APPLIED" -ne "$EXPECTED" ]; then
  log "WARNING: migration count differs. That is expected only if the backup"
  log "         predates migrations added since. Restoring it requires running"
  log "         'prisma migrate deploy' before starting the application."
fi

FAILED_MIGRATIONS="$(pg_exec psql --username "$POSTGRES_USER" --dbname "$SCRATCH_DB" -tAc \
  "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL;" \
  | tr -d '[:space:]')"
[ "$FAILED_MIGRATIONS" = "0" ] || fail "restored database contains ${FAILED_MIGRATIONS} failed/rolled-back migration(s)."

# --- 5. row integrity where practical -------------------------------------
# Row counts plus two referential-integrity probes. The FK probes matter more
# than the counts: they prove the dump restored a *coherent* graph, not just
# a pile of rows.
log "STEP 5/5 verify row integrity"
echo "--- row counts in restored database ---"
pg_exec psql --username "$POSTGRES_USER" --dbname "$SCRATCH_DB" -P pager=off -c "
  SELECT 'users' AS table, count(*) FROM users
  UNION ALL SELECT 'companies', count(*) FROM companies
  UNION ALL SELECT 'contacts', count(*) FROM contacts
  UNION ALL SELECT 'conversations', count(*) FROM conversations
  UNION ALL SELECT 'messages', count(*) FROM messages
  UNION ALL SELECT 'campaigns', count(*) FROM campaigns
  UNION ALL SELECT 'campaign_recipients', count(*) FROM campaign_recipients
  UNION ALL SELECT 'meta_webhook_events', count(*) FROM meta_webhook_events
  ORDER BY 1;"

ORPHAN_MESSAGES="$(pg_exec psql --username "$POSTGRES_USER" --dbname "$SCRATCH_DB" -tAc \
  "SELECT count(*) FROM messages m
     LEFT JOIN conversations c
       ON c.organization_id = m.organization_id
      AND c.company_id = m.company_id
      AND c.id = m.conversation_id
    WHERE c.id IS NULL;" | tr -d '[:space:]')"
[ "$ORPHAN_MESSAGES" = "0" ] || fail "referential integrity broken: ${ORPHAN_MESSAGES} message(s) without a conversation."

ORPHAN_RECIPIENTS="$(pg_exec psql --username "$POSTGRES_USER" --dbname "$SCRATCH_DB" -tAc \
  "SELECT count(*) FROM campaign_recipients r
     LEFT JOIN campaigns c
       ON c.organization_id = r.organization_id
      AND c.company_id = r.company_id
      AND c.id = r.campaign_id
    WHERE c.id IS NULL;" | tr -d '[:space:]')"
[ "$ORPHAN_RECIPIENTS" = "0" ] || fail "referential integrity broken: ${ORPHAN_RECIPIENTS} campaign recipient(s) without a campaign."

log "referential integrity checks passed (0 orphaned messages, 0 orphaned recipients)"

echo "==========================================================="
echo " RESTORE REHEARSAL PASSED"
echo "   $(basename "$TARGET_FILE") is restorable and coherent."
echo "==========================================================="
