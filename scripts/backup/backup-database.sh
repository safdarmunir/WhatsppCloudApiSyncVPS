#!/usr/bin/env bash
#
# Creates one encrypted, compressed, timestamped PostgreSQL backup.
#
#   BACKUP_ENCRYPTION_PASSPHRASE=... ./scripts/backup/backup-database.sh
#
# Pipeline:
#   pg_dump -Fc -Z9 (inside the container)  ->  openssl AES-256-CBC (host)
#
# Compression happens inside pg_dump, before encryption — encrypted bytes are
# incompressible, so the order matters. The dump never touches the container's
# filesystem: it streams straight out through the pipe, so a full backup does
# not need free space inside the database volume.
#
# Exit codes: 0 success, non-zero failure (suitable for cron/systemd alerting).

set -euo pipefail
# Without pipefail-aware checking, a pg_dump failure mid-stream would still
# produce a "successful" encrypted file containing a truncated dump.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_cmd docker
require_cmd openssl
require_cmd sha256sum
require_passphrase
require_pg_env
ensure_backup_dir

TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BASENAME="cloudvision-${POSTGRES_DB}-${TIMESTAMP}"
TARGET="${BACKUP_DIR}/${BASENAME}.${BACKUP_FILE_EXT}"
META="${BACKUP_DIR}/${BASENAME}.meta.json"
TMP="${TARGET}.partial"

cleanup_partial() {
  # Never leave a half-written file that `list`/`restore` could mistake for a
  # usable backup.
  [ -f "$TMP" ] && rm -f "$TMP" || true
}
trap cleanup_partial EXIT

log "starting backup of database '${POSTGRES_DB}' -> ${TARGET}"
START_EPOCH="$(date -u +%s)"

# Two explicit steps rather than one long `pg_dump | openssl` pipe.
#
# A single pipe is elegant but couples two long-running processes: a stall in
# either one hangs the whole backup with no indication of which side is stuck,
# and it proved unreliable when the dump is produced through `docker compose
# exec` on some hosts. Splitting the steps gives unambiguous per-step error
# attribution and a size check on the raw dump before any encryption work.
#
# TRADE-OFF: this writes a transient PLAINTEXT dump to disk. It is created
# inside a mode-0700 temporary directory and removed on every exit path
# (including failure and SIGINT). The staging filesystem should still be on an
# encrypted volume — see docs/RUNBOOK_BACKUP_RESTORE.md.
# Staged alongside the destination rather than in the system temp dir: same
# filesystem (so the final move is atomic, not a cross-device copy) and the
# operator only has to protect one location.
STAGE_DIR="${BACKUP_DIR}/.staging"
mkdir -p "$STAGE_DIR"
chmod 700 "$STAGE_DIR" 2>/dev/null || true
PLAIN_DUMP="${STAGE_DIR}/${BASENAME}.pgcustom"

cleanup_all() {
  # Plaintext must never outlive the run.
  rm -rf "$STAGE_DIR" 2>/dev/null || true
  cleanup_partial
}
trap cleanup_all EXIT INT TERM

# --- step 1: dump (compressed by pg_dump itself, before encryption) ---
log "step 1/2 dumping database"
if ! pg_exec pg_dump       --username "$POSTGRES_USER"       --dbname "$POSTGRES_DB"       --format=custom       --compress=9       --no-owner       --no-privileges       > "$PLAIN_DUMP"; then
  fail "pg_dump failed. No backup was written."
fi

RAW_BYTES="$(wc -c < "$PLAIN_DUMP" | tr -d '[:space:]')"
if [ "$RAW_BYTES" -lt 1024 ]; then
  fail "pg_dump produced an implausibly small dump (${RAW_BYTES} bytes) — treating as a failure."
fi
log "dump complete: ${RAW_BYTES} bytes (compressed)"

# --- step 2: encrypt ---
log "step 2/2 encrypting"
if ! encrypt_stream < "$PLAIN_DUMP" > "$TMP"; then
  fail "encryption failed. No backup was written."
fi

# Plaintext is no longer needed — remove it now rather than waiting for exit,
# so it exists for the shortest possible window.
rm -f "$PLAIN_DUMP"

SIZE_BYTES="$(wc -c < "$TMP" | tr -d '[:space:]')"
if [ "$SIZE_BYTES" -lt 1024 ]; then
  fail "backup is implausibly small (${SIZE_BYTES} bytes) — treating as a failure."
fi

mv "$TMP" "$TARGET"
# Keep cleaning the stage dir, but the finished artifact is no longer "partial".
trap 'rm -rf "$STAGE_DIR" 2>/dev/null || true' EXIT INT TERM

SHA256="$(checksum_file "$TARGET")"
END_EPOCH="$(date -u +%s)"
DURATION=$(( END_EPOCH - START_EPOCH ))

# Sidecar metadata. Contains no secret material — only what an operator needs
# to identify, verify and order backups without decrypting them.
cat > "$META" <<EOF
{
  "file": "$(basename "$TARGET")",
  "database": "${POSTGRES_DB}",
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "sizeBytes": ${SIZE_BYTES},
  "sha256": "${SHA256}",
  "durationSeconds": ${DURATION},
  "format": "pg_dump custom (-Fc -Z9), then AES-256-CBC PBKDF2/${BACKUP_PBKDF2_ITER}",
  "pgDumpVersion": "$(pg_exec pg_dump --version | tr -d '\r')"
}
EOF

log "backup complete: ${SIZE_BYTES} bytes in ${DURATION}s (sha256 ${SHA256:0:16}...)"

# ---------------------------------------------------------------------------
# Verify immediately. An unverified backup is a guess — this decrypts and
# reads the archive's table of contents, which fails loudly on a truncated or
# mis-encrypted file while it is still cheap to re-run.
# ---------------------------------------------------------------------------
log "verifying freshly written backup"
if ! "$(dirname "${BASH_SOURCE[0]}")/verify-backup.sh" "$TARGET" >/dev/null; then
  fail "verification FAILED for ${TARGET}. The backup is not trustworthy."
fi
log "verification passed"

# ---------------------------------------------------------------------------
# Offsite copy. A backup that only exists on the machine it protects is not a
# backup — the single most likely disaster (host loss) takes both.
# ---------------------------------------------------------------------------
if [ -n "$BACKUP_REMOTE_CMD" ]; then
  for FILE in "$TARGET" "$META"; do
    CMD="${BACKUP_REMOTE_CMD//\{\{FILE\}\}/$FILE}"
    log "copying offsite: $(basename "$FILE")"
    if ! eval "$CMD"; then
      # Loud, non-zero exit: the local backup exists but is NOT yet protected
      # against host loss, and an operator must know.
      fail "offsite copy failed for $(basename "$FILE"). Local backup kept at ${TARGET}."
    fi
  done
  log "offsite copy complete"
else
  log "WARNING: BACKUP_REMOTE_CMD is not set — this backup exists only on this host."
fi

# ---------------------------------------------------------------------------
# Retention. Applied only after a successful, verified backup, so a run of
# failures can never delete the last good copy.
# ---------------------------------------------------------------------------
if [ "$BACKUP_RETENTION_DAYS" -gt 0 ]; then
  PRUNED=0
  while IFS= read -r OLD; do
    [ -z "$OLD" ] && continue
    rm -f "$OLD" "${OLD%.${BACKUP_FILE_EXT}}.meta.json"
    PRUNED=$(( PRUNED + 1 ))
    log "pruned expired backup: $(basename "$OLD")"
  done < <(find "$BACKUP_DIR" -maxdepth 1 -name "*.${BACKUP_FILE_EXT}" -type f \
             -mtime "+${BACKUP_RETENTION_DAYS}" 2>/dev/null || true)
  log "retention: ${BACKUP_RETENTION_DAYS} days, ${PRUNED} file(s) pruned"
fi

log "OK ${TARGET}"
echo "$TARGET"
