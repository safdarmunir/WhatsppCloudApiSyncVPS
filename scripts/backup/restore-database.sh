#!/usr/bin/env bash
#
# Restores a backup into a NAMED target database.
#
#   BACKUP_ENCRYPTION_PASSPHRASE=... \
#   ./scripts/backup/restore-database.sh <backup-file> <target-database> [--force]
#
# SAFETY
#   Refuses to restore over the configured production database ($POSTGRES_DB)
#   unless --force is given AND the operator types the database name back.
#   Restoring is destructive: --clean drops and recreates every object.
#
#   For rehearsals use test-restore.sh instead, which builds and destroys a
#   throwaway database and never touches an existing one.

set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

TARGET_FILE="${1:-}"
TARGET_DB="${2:-}"
FORCE="${3:-}"

[ -n "$TARGET_FILE" ] && [ -n "$TARGET_DB" ] \
  || fail "usage: restore-database.sh <backup-file> <target-database> [--force]"
[ -f "$TARGET_FILE" ] || fail "no such backup file: $TARGET_FILE"

require_cmd docker
require_cmd openssl
require_passphrase
require_pg_env

# --- guard against an accidental production overwrite ---
if [ "$TARGET_DB" = "${POSTGRES_DB}" ] && [ "$FORCE" != "--force" ]; then
  fail "refusing to restore over '${TARGET_DB}' (the configured POSTGRES_DB).
  This DESTROYS the current contents of that database.
  If that is genuinely what you want, re-run with --force."
fi

if [ "$FORCE" = "--force" ]; then
  printf 'About to DESTROY and replace database "%s". Type the database name to confirm: ' "$TARGET_DB" >&2
  read -r CONFIRM
  [ "$CONFIRM" = "$TARGET_DB" ] || fail "confirmation did not match — aborted."
fi

log "verifying backup before restoring"
"$(dirname "${BASH_SOURCE[0]}")/verify-backup.sh" "$TARGET_FILE" >/dev/null \
  || fail "backup failed verification — refusing to restore from it."

TMP_DIR="$(mktemp -d)"
cleanup() { rm -rf "$TMP_DIR"; container_cleanup; }
trap cleanup EXIT
PLAIN="${TMP_DIR}/restore.dump"
decrypt_stream < "$TARGET_FILE" > "$PLAIN"

log "ensuring target database '${TARGET_DB}' exists"
pg_exec psql --username "$POSTGRES_USER" --dbname postgres -v ON_ERROR_STOP=1 \
  -c "SELECT 1 FROM pg_database WHERE datname = '${TARGET_DB}';" | grep -q 1 \
  || pg_exec psql --username "$POSTGRES_USER" --dbname postgres -v ON_ERROR_STOP=1 \
       -c "CREATE DATABASE \"${TARGET_DB}\";"

log "restoring into '${TARGET_DB}' (this drops and recreates existing objects)"
# --clean --if-exists makes the restore idempotent over an existing schema.
# --no-owner/--no-privileges because roles differ between environments and the
# application connects as a single user anyway.
# --exit-on-error surfaces a partial restore instead of silently continuing.
# Copy in so pg_restore gets a seekable archive (see lib.sh).
container_push "$PLAIN"
if ! pg_exec pg_restore \
      --username "$POSTGRES_USER" \
      --dbname "$TARGET_DB" \
      --clean --if-exists \
      --no-owner --no-privileges \
      --exit-on-error \
      "$CONTAINER_STAGE"; then
  fail "pg_restore reported errors — the restore is INCOMPLETE."
fi

log "restore complete into '${TARGET_DB}'"
