#!/usr/bin/env bash
#
# Verifies that a backup file is decryptable and structurally readable.
#
#   BACKUP_ENCRYPTION_PASSPHRASE=... ./scripts/backup/verify-backup.sh <file>
#
# Checks, in order:
#   1. the file exists and is non-trivial
#   2. the recorded sha256 still matches (bit-rot / truncation detection)
#   3. it decrypts with the supplied passphrase
#   4. pg_restore can parse its table of contents
#   5. the expected core tables are present in that table of contents
#
# Step 5 is what turns "the file opens" into "the file contains a CloudVision
# database". A dump that decrypts but contains no `campaigns` table is not a
# usable backup, and finding that out during an incident is too late.

set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

TARGET="${1:-}"
[ -n "$TARGET" ] || fail "usage: verify-backup.sh <backup-file>"
[ -f "$TARGET" ] || fail "no such backup file: $TARGET"

require_cmd openssl
require_cmd docker
require_passphrase

# Tables whose absence means the dump is not a usable CloudVision database.
# Deliberately spans tenancy, messaging and campaigns so a partial dump is
# caught.
EXPECTED_TABLES=(
  users organizations companies company_memberships sessions
  contacts conversations messages
  whatsapp_connections whatsapp_templates
  campaigns campaign_recipients
  meta_webhook_events plans workspace_subscriptions
)

log "verifying $(basename "$TARGET")"

SIZE_BYTES="$(wc -c < "$TARGET" | tr -d '[:space:]')"
[ "$SIZE_BYTES" -ge 1024 ] || fail "file is implausibly small (${SIZE_BYTES} bytes)"

# --- checksum, when a sidecar exists ---
META="${TARGET%.${BACKUP_FILE_EXT}}.meta.json"
if [ -f "$META" ]; then
  RECORDED="$(grep -o '"sha256"[[:space:]]*:[[:space:]]*"[^"]*"' "$META" | sed 's/.*"\([0-9a-f]\{64\}\)".*/\1/')"
  ACTUAL="$(checksum_file "$TARGET")"
  if [ -n "$RECORDED" ] && [ "$RECORDED" != "$ACTUAL" ]; then
    fail "checksum mismatch — file has changed since it was written.
  recorded: ${RECORDED}
  actual:   ${ACTUAL}"
  fi
  log "checksum OK"
else
  log "no sidecar metadata; skipping checksum check"
fi

# --- decrypt + parse table of contents ---
# pg_restore --list needs a seekable file, so decrypt to a temp file rather
# than a pipe. Created with a restrictive umask and removed on every exit
# path, including failure, so plaintext never lingers.
TMP_DIR="$(mktemp -d)"
cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT
( umask 077 )
PLAIN="${TMP_DIR}/decrypted.dump"

if ! decrypt_stream < "$TARGET" > "$PLAIN" 2>/dev/null; then
  fail "decryption failed — wrong BACKUP_ENCRYPTION_PASSPHRASE, or the file is corrupt."
fi
log "decryption OK ($(wc -c < "$PLAIN" | tr -d '[:space:]') bytes plaintext)"

# pg_restore needs a SEEKABLE archive for the custom format, so the
# decrypted dump is copied into the container rather than piped in.
TOC="${TMP_DIR}/toc.txt"
trap 'container_cleanup; cleanup' EXIT
container_push "$PLAIN"
if ! pg_exec pg_restore --list "$CONTAINER_STAGE" > "$TOC" 2>"${TMP_DIR}/err.txt"; then
  fail "pg_restore could not read the archive: $(head -3 "${TMP_DIR}/err.txt" | tr '\n' ' ')"
fi
log "archive table of contents readable ($(wc -l < "$TOC" | tr -d '[:space:]') entries)"

# --- expected content ---
MISSING=()
for TABLE in "${EXPECTED_TABLES[@]}"; do
  if ! grep -qE "TABLE (DATA )?public ${TABLE}( |$)" "$TOC"; then
    MISSING+=("$TABLE")
  fi
done

if [ "${#MISSING[@]}" -gt 0 ]; then
  fail "backup is missing expected table(s): ${MISSING[*]}"
fi

log "all ${#EXPECTED_TABLES[@]} expected tables present"
log "VERIFIED $(basename "$TARGET")"
