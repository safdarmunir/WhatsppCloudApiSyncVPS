#!/usr/bin/env bash
# Shared helpers for the CloudVision backup/restore tooling.
#
# Sourced by every script in this directory. Contains no secrets and prints
# none: the encryption passphrase is only ever passed to openssl through an
# environment variable (`-pass env:VAR`), never on a command line, because
# command lines are visible to any user via `ps`.

set -euo pipefail

# ---------------------------------------------------------------------------
# Configuration (all overridable through the environment)
# ---------------------------------------------------------------------------
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# Where finished backups are staged locally before being copied offsite.
# MUST NOT be a path inside the postgres container, and on a real deployment
# should be a separate volume/disk from the Postgres data directory.
BACKUP_DIR="${BACKUP_DIR:-${REPO_ROOT}/backups}"

# Compose project used to reach Postgres. Production has no published
# database port by design, so every pg_dump/pg_restore runs *inside* the
# container via `compose exec`.
BACKUP_COMPOSE_FILE="${BACKUP_COMPOSE_FILE:-docker-compose.production.yml}"
BACKUP_PG_SERVICE="${BACKUP_PG_SERVICE:-postgres}"

BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"

# Optional offsite copy. A command template run once per finished backup with
# {{FILE}} replaced by the absolute path. Deliberately a template rather than
# a hardcoded provider so credentials live in the operator's own tooling
# (rclone.conf, aws profile, ssh agent) and never in this repository.
#   Examples:
#     BACKUP_REMOTE_CMD='rclone copy {{FILE}} b2:cloudvision-backups/'
#     BACKUP_REMOTE_CMD='aws s3 cp {{FILE}} s3://cloudvision-backups/'
#     BACKUP_REMOTE_CMD='scp {{FILE}} backups@offsite.example:/srv/cloudvision/'
BACKUP_REMOTE_CMD="${BACKUP_REMOTE_CMD:-}"

# openssl PBKDF2 iterations. High enough to make an offline attack on a
# stolen backup expensive, low enough to be instant on a 2-vCPU box.
BACKUP_PBKDF2_ITER="${BACKUP_PBKDF2_ITER:-200000}"

BACKUP_FILE_EXT="dump.enc"

# ---------------------------------------------------------------------------
# Logging — structured-ish, stderr, never carries secret values
# ---------------------------------------------------------------------------
log()  { printf '%s [backup] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
fail() { printf '%s [backup] ERROR: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# Preconditions
# ---------------------------------------------------------------------------
require_cmd() {
  command -v "$1" >/dev/null 2>&1 || fail "required command not found: $1"
}

require_passphrase() {
  if [ -z "${BACKUP_ENCRYPTION_PASSPHRASE:-}" ]; then
    fail "BACKUP_ENCRYPTION_PASSPHRASE is not set.
  Backups are encrypted at rest and this is the key. It must be supplied
  through the environment (or a secret manager) and stored SEPARATELY from
  the backups themselves — a backup and its key in the same place is a
  backup with no encryption. See docs/RUNBOOK_KEY_RECOVERY.md."
  fi
}

# Postgres connection details, read from the environment the same way Compose
# reads them. Never echoed.
require_pg_env() {
  : "${POSTGRES_USER:?POSTGRES_USER is required}"
  : "${POSTGRES_DB:?POSTGRES_DB is required}"
}

compose() {
  # MSYS_NO_PATHCONV / MSYS2_ARG_CONV_EXCL stop Git Bash on Windows from
  # rewriting arguments that look like absolute POSIX paths into Windows
  # paths. Without it, an in-container path such as /tmp/restore.pgcustom is
  # silently rewritten to C:/Users/.../Temp/restore.pgcustom before the Docker
  # CLI ever sees it, and the container command fails with "No such file".
  # Both variables are ignored on Linux, where they are simply unset noise.
  # shellcheck disable=SC2086
  ( cd "$REPO_ROOT" && MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'       docker compose -f "$BACKUP_COMPOSE_FILE" "$@" )
}

# Runs a command inside the Postgres container with stdin/stdout passed
# through untouched (-T disables TTY allocation, which would corrupt a binary
# dump stream).
# stdin is closed explicitly: `docker compose exec -T` reads stdin until
# EOF, so inheriting the caller's terminal (or an idle pipe) can make it
# block forever. Calls that genuinely feed data in use pg_exec_stdin.
pg_exec() {
  compose exec -T "$BACKUP_PG_SERVICE" "$@" < /dev/null
}

# Same, but stdin stays connected so the caller can pipe a dump in.
pg_exec_stdin() {
  compose exec -T "$BACKUP_PG_SERVICE" "$@"
}

# pg_dump's custom format is a SEEKABLE archive: pg_restore must be able to
# rewind to read the table of contents, so it cannot be fed through a pipe
# (`pg_restore /dev/stdin` fails with "did not find magic string in file
# header"). These helpers copy the decrypted dump into the container so
# pg_restore operates on a real file, then remove it again.
#
# The in-container copy is PLAINTEXT for the duration of the operation. It
# lives under /tmp inside the container, is named per-invocation, and
# container_cleanup is registered on every exit path by the callers.
CONTAINER_STAGE="/tmp/cloudvision-restore-$$.pgcustom"

# `docker compose cp` takes a HOST path on one side and a CONTAINER path on
# the other. On Git Bash the Docker CLI is a native Windows binary, so the
# host side must be a Windows path while the container side must stay POSIX.
# cygpath performs exactly that one-sided translation; on Linux it does not
# exist and the path is already correct, so the fallback is a no-op.
host_path() {
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -w "$1"
  else
    printf '%s' "$1"
  fi
}

container_push() {
  local LOCAL_FILE="$1"
  compose cp "$(host_path "$LOCAL_FILE")" "${BACKUP_PG_SERVICE}:${CONTAINER_STAGE}"
}

container_cleanup() {
  pg_exec rm -f "$CONTAINER_STAGE" >/dev/null 2>&1 || true
}

ensure_backup_dir() {
  mkdir -p "$BACKUP_DIR"
}

# ---------------------------------------------------------------------------
# Encryption helpers
#
# AES-256-CBC with a PBKDF2-derived key and a random salt. openssl is used
# rather than gpg because it is already present on every host that runs
# Docker and needs no keyring state. The dump is compressed by pg_dump itself
# (custom format, -Z) *before* encryption — encrypting first would make the
# output incompressible.
# ---------------------------------------------------------------------------
encrypt_stream() {
  openssl enc -aes-256-cbc -salt -pbkdf2 -iter "$BACKUP_PBKDF2_ITER" \
    -pass env:BACKUP_ENCRYPTION_PASSPHRASE
}

decrypt_stream() {
  openssl enc -d -aes-256-cbc -pbkdf2 -iter "$BACKUP_PBKDF2_ITER" \
    -pass env:BACKUP_ENCRYPTION_PASSPHRASE
}

checksum_file() {
  # sha256sum prints "<hash>  <path>"; keep only the hash so the file is
  # location-independent.
  sha256sum "$1" | awk '{print $1}'
}
