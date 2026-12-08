#!/usr/bin/env bash
#
# Lists local backups, newest first, with size and age.
#
#   ./scripts/backup/list-backups.sh
#
# Reads sidecar metadata only — never decrypts, so it needs no passphrase and
# is safe to run from a monitoring check.

set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[ -d "$BACKUP_DIR" ] || { log "no backup directory at ${BACKUP_DIR}"; exit 0; }

COUNT=0
printf '%-52s %12s %22s %s\n' "FILE" "SIZE" "CREATED (UTC)" "SHA256"
printf '%s\n' "----------------------------------------------------------------------------------------------------------"

while IFS= read -r FILE; do
  [ -z "$FILE" ] && continue
  COUNT=$(( COUNT + 1 ))
  META="${FILE%.${BACKUP_FILE_EXT}}.meta.json"
  SIZE="$(wc -c < "$FILE" | tr -d '[:space:]')"
  if [ -f "$META" ]; then
    CREATED="$(grep -o '"createdAt"[[:space:]]*:[[:space:]]*"[^"]*"' "$META" | sed 's/.*"\(.*\)"/\1/')"
    SHA="$(grep -o '"sha256"[[:space:]]*:[[:space:]]*"[^"]*"' "$META" | sed 's/.*"\([0-9a-f]\{64\}\)".*/\1/')"
  else
    CREATED="(no metadata)"
    SHA="(unknown)"
  fi
  printf '%-52s %12s %22s %s\n' "$(basename "$FILE")" "$SIZE" "$CREATED" "${SHA:0:16}..."
done < <(ls -1t "${BACKUP_DIR}"/*."${BACKUP_FILE_EXT}" 2>/dev/null || true)

echo
if [ "$COUNT" -eq 0 ]; then
  log "no backups found in ${BACKUP_DIR}"
else
  log "${COUNT} backup(s) in ${BACKUP_DIR}; retention ${BACKUP_RETENTION_DAYS} days"
fi
