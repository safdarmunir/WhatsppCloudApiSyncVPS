#!/usr/bin/env bash
#
# Production preflight. Run BEFORE every deploy and upgrade.
#
#   ./scripts/preflight.sh
#
# Validates configuration, connectivity and host capacity, and exits non-zero
# on any FAIL so it can gate an automated deploy.
#
# SECRET SAFETY: this script never prints a secret value. Secrets are checked
# for presence, length and format only, and reported as PASS/FAIL. Read the
# code before trusting that claim — every check on a sensitive variable uses
# ${#VAR} (length) or a pattern test, never an echo of the value.

set -uo pipefail   # deliberately NOT -e: every check must run so the operator
                   # sees the full picture, not just the first failure.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.production.yml}"

PASS_COUNT=0
FAIL_COUNT=0
WARN_COUNT=0

green()  { printf '\033[32m%s\033[0m' "$1"; }
red()    { printf '\033[31m%s\033[0m' "$1"; }
yellow() { printf '\033[33m%s\033[0m' "$1"; }

pass() { PASS_COUNT=$((PASS_COUNT+1)); printf '  [%s] %s\n' "$(green PASS)" "$1"; }
fail() { FAIL_COUNT=$((FAIL_COUNT+1)); printf '  [%s] %s\n' "$(red FAIL)" "$1"; }
warn() { WARN_COUNT=$((WARN_COUNT+1)); printf '  [%s] %s\n' "$(yellow WARN)" "$1"; }
section() { printf '\n\033[1m%s\033[0m\n' "$1"; }

# --- helpers ---------------------------------------------------------------

# Presence only. Never prints the value.
require_set() {
  local name="$1" desc="$2"
  local value="${!name:-}"
  if [ -z "$value" ]; then
    fail "$name is not set — $desc"
  else
    pass "$name is set (${#value} chars)"
  fi
}

require_equals() {
  local name="$1" expected="$2"
  local value="${!name:-}"
  if [ "$value" = "$expected" ]; then
    pass "$name = $expected"
  else
    fail "$name must be '$expected' (found '${value:-<unset>}')"
  fi
}

require_min_length() {
  local name="$1" min="$2"
  local value="${!name:-}"
  if [ -z "$value" ]; then
    fail "$name is not set"
  elif [ "${#value}" -lt "$min" ]; then
    fail "$name is too short (${#value} chars, need >= $min)"
  else
    pass "$name length OK (${#value} chars)"
  fi
}

require_https() {
  local name="$1"
  local value="${!name:-}"
  case "$value" in
    https://*) pass "$name is https" ;;
    "")        fail "$name is not set" ;;
    *)         fail "$name must be an https:// URL (session cookies are secure-only in production)" ;;
  esac
}

# --- resolved-compose checks -----------------------------------------------
#
# The runtime-mode settings (NODE_ENV, META_GRAPH_MOCK,
# CREDENTIAL_ENCRYPTION_PROVIDER, TRUST_PROXY) are HARDCODED in the compose
# file precisely so a stray .env or exported shell variable cannot weaken
# them. Checking the shell environment for them was therefore wrong twice
# over: it fails on a correctly-configured host, and it pushes the operator
# to export the very overrides the hardcoding exists to defeat.
#
# These assert the value the containers will actually receive, by reading the
# fully-resolved `docker compose config` output.

COMPOSE_CONFIG_CACHE=""
COMPOSE_CONFIG_LOADED=0

load_compose_config() {
  [ "$COMPOSE_CONFIG_LOADED" = "1" ] && return 0
  COMPOSE_CONFIG_LOADED=1
  COMPOSE_CONFIG_CACHE="$( cd "$REPO_ROOT" && docker compose -f "$COMPOSE_FILE" config 2>/dev/null )"
}

# Every occurrence of the key in the resolved config must equal $2. Reporting
# the resolved value is safe: these are modes and booleans, never secrets.
require_compose_equals() {
  local name="$1" expected="$2"
  load_compose_config
  if [ -z "$COMPOSE_CONFIG_CACHE" ]; then
    fail "$name could not be verified — '${COMPOSE_FILE}' did not resolve (see section 6)"
    return
  fi

  local values
  values="$(printf '%s\n' "$COMPOSE_CONFIG_CACHE" \
    | sed -nE "s/^[[:space:]]+${name}:[[:space:]]*[\"']?([^\"']*)[\"']?[[:space:]]*$/\1/p" \
    | sort -u)"

  if [ -z "$values" ]; then
    fail "$name is not set anywhere in the resolved ${COMPOSE_FILE}"
  elif [ "$values" = "$expected" ]; then
    pass "$name = $expected (hardcoded in ${COMPOSE_FILE})"
  else
    fail "$name must be '$expected' in ${COMPOSE_FILE} (resolved to: $(printf '%s' "$values" | tr '\n' '/'))"
  fi

  # The compose value wins regardless, but a conflicting shell value means
  # somebody believes they are configuring something that is inert.
  local shell_value="${!name:-}"
  if [ -n "$shell_value" ] && [ "$shell_value" != "$expected" ]; then
    warn "$name is also set to '${shell_value}' in the environment — ignored, ${COMPOSE_FILE} hardcodes it"
  fi
}

echo "==========================================================="
echo " CloudVision production preflight"
echo " compose file: ${COMPOSE_FILE}"
echo "==========================================================="

# ---------------------------------------------------------------------------
section "1. Runtime mode (as resolved by ${COMPOSE_FILE})"
# ---------------------------------------------------------------------------
require_compose_equals NODE_ENV production
require_compose_equals META_GRAPH_MOCK false
require_compose_equals CREDENTIAL_ENCRYPTION_PROVIDER env-key
require_compose_equals TRUST_PROXY true
require_compose_equals OUTBOUND_WEBHOOKS_ALLOW_PRIVATE_DESTINATIONS false
require_compose_equals UV_THREADPOOL_SIZE 64

# ---------------------------------------------------------------------------
section "2. Secrets (presence/format only — values never printed)"
# ---------------------------------------------------------------------------
# Base64 of exactly 32 bytes. Decoded length is checked, never the content.
if [ -n "${CREDENTIAL_ENCRYPTION_KEY:-}" ]; then
  DECODED_LEN="$(printf '%s' "$CREDENTIAL_ENCRYPTION_KEY" | base64 -d 2>/dev/null | wc -c | tr -d '[:space:]')"
  if [ "$DECODED_LEN" = "32" ]; then
    pass "CREDENTIAL_ENCRYPTION_KEY decodes to 32 bytes"
  else
    fail "CREDENTIAL_ENCRYPTION_KEY must be base64 of exactly 32 bytes (decoded to ${DECODED_LEN:-0})"
  fi
else
  fail "CREDENTIAL_ENCRYPTION_KEY is not set"
fi

require_min_length INTERNAL_WORKER_SECRET 32
require_set META_APP_SECRET "Meta webhook signature verification fails closed without it"
require_set META_WEBHOOK_VERIFY_TOKEN "the Meta webhook GET handshake cannot succeed without it"
require_set META_APP_ID "Embedded Signup reports itself unavailable without it"
require_set META_CONFIG_ID "Embedded Signup reports itself unavailable without it"
require_set POSTGRES_PASSWORD "database authentication"
require_set POSTGRES_USER "database authentication"
require_set POSTGRES_DB "database name"

# ---------------------------------------------------------------------------
section "3. Public origins"
# ---------------------------------------------------------------------------
require_https WEB_ORIGIN
require_https PUBLIC_API_URL
require_set CADDY_WEB_DOMAIN "Caddy cannot obtain a certificate without it"
require_set CADDY_API_DOMAIN "Caddy cannot obtain a certificate without it"
require_set CADDY_ACME_EMAIL "certificate expiry notices"

# TRUST_PROXY is asserted in section 1 against the resolved compose config —
# the compose file hardcodes it, so the shell environment is not the source
# of truth for it.

# ---------------------------------------------------------------------------
section "4. Backups"
# ---------------------------------------------------------------------------
require_set BACKUP_ENCRYPTION_PASSPHRASE "backups are encrypted with it; store it separately from the backups"
if [ -n "${BACKUP_REMOTE_CMD:-}" ]; then
  pass "BACKUP_REMOTE_CMD is configured (offsite copy enabled)"
else
  warn "BACKUP_REMOTE_CMD is not set — backups would exist only on this host, which the most likely disaster destroys"
fi
BACKUP_TARGET_DIR="${BACKUP_DIR:-${REPO_ROOT}/backups}"
if [ -d "$BACKUP_TARGET_DIR" ] || mkdir -p "$BACKUP_TARGET_DIR" 2>/dev/null; then
  pass "backup directory is writable (${BACKUP_TARGET_DIR})"
else
  fail "backup directory is not writable: ${BACKUP_TARGET_DIR}"
fi

# ---------------------------------------------------------------------------
section "5. Tooling"
# ---------------------------------------------------------------------------
for CMD in docker openssl sha256sum; do
  if command -v "$CMD" >/dev/null 2>&1; then pass "$CMD present"; else fail "$CMD not found"; fi
done
if docker compose version >/dev/null 2>&1; then
  pass "docker compose v2 available"
else
  fail "docker compose v2 not available (deploy.resources limits require it)"
fi

# ---------------------------------------------------------------------------
section "6. Compose configuration"
# ---------------------------------------------------------------------------
if [ -f "${REPO_ROOT}/${COMPOSE_FILE}" ]; then
  pass "${COMPOSE_FILE} exists"
  if ( cd "$REPO_ROOT" && docker compose -f "$COMPOSE_FILE" config -q >/dev/null 2>&1 ); then
    pass "compose configuration is valid and every required variable resolves"
  else
    fail "compose configuration is invalid or a required variable is missing — run: docker compose -f ${COMPOSE_FILE} config"
  fi
else
  fail "${COMPOSE_FILE} not found"
fi

if [ -f "${REPO_ROOT}/infrastructure/caddy/Caddyfile" ]; then
  pass "Caddyfile present"
  # The worker-only /internal/* namespace must be refused at the edge on both
  # hostnames. Behaviour is proven by scripts/verify-caddy-internal-routes.sh;
  # this only catches the rules being deleted.
  if grep -qE '^[[:space:]]*respond @internal_routes 404' "${REPO_ROOT}/infrastructure/caddy/Caddyfile" \
    && grep -qE '^[[:space:]]*respond @backend_internal_routes 404' "${REPO_ROOT}/infrastructure/caddy/Caddyfile"; then
    pass "Caddyfile refuses /internal/* on the API and web hostnames"
  else
    fail "Caddyfile no longer refuses /internal/* at the edge — worker-only routes would be proxied publicly"
  fi
else
  fail "infrastructure/caddy/Caddyfile not found — the stack has no TLS terminator"
fi

# Network exposure, from the resolved config: only Caddy may publish on a
# non-loopback address; api/web stay loopback-only (host diagnostics), and
# the worker (health port), Postgres and Redis publish nothing at all.
load_compose_config
if [ -n "$COMPOSE_CONFIG_CACHE" ]; then
  # One "service host_ip published" line per published port. The resolved
  # config always uses the long port syntax; a missing host_ip means all
  # interfaces.
  PUBLISHED_PORTS="$(printf '%s\n' "$COMPOSE_CONFIG_CACHE" | awk '
    function flush() { if (pub != "") print svc, (ip == "" ? "0.0.0.0" : ip), pub; ip = ""; pub = "" }
    /^services:/                { in_services = 1; next }
    /^[^[:space:]]/             { flush(); in_services = 0; in_ports = 0 }
    !in_services                { next }
    /^  [^[:space:]][^:]*:$/    { flush(); in_ports = 0; svc = $1; sub(/:$/, "", svc); next }
    /^    ports:/               { in_ports = 1; next }
    /^    [^[:space:]-]/        { flush(); in_ports = 0; next }
    in_ports && /^      - /     { flush() }
    in_ports && /host_ip:/      { ip = $NF }
    in_ports && /published:/    { pub = $NF; gsub(/"/, "", pub) }
    END                         { flush() }
  ')"
  EXPOSURE_OK=1
  while read -r SVC IP PORT; do
    [ -z "${SVC:-}" ] && continue
    case "$SVC" in
      caddy) ;;
      api | web)
        if [ "$IP" != "127.0.0.1" ] && [ "$IP" != "::1" ]; then
          fail "${SVC} publishes port ${PORT} on ${IP} — it must bind to 127.0.0.1 only (Caddy is the only public entry point)"
          EXPOSURE_OK=0
        fi
        ;;
      *)
        fail "${SVC} publishes port ${PORT} on ${IP} — it must not publish any port"
        EXPOSURE_OK=0
        ;;
    esac
  done <<< "$PUBLISHED_PORTS"
  [ "$EXPOSURE_OK" = 1 ] && pass "only caddy publishes publicly; api/web are loopback-only; worker, postgres and redis publish nothing"
fi

# No .env may ever be baked into an image.
if grep -qE '^\.env\*?$|^\.env$' "${REPO_ROOT}/.dockerignore" 2>/dev/null; then
  pass ".dockerignore excludes .env files"
else
  fail ".dockerignore does not exclude .env — secrets could be baked into an image"
fi

# ---------------------------------------------------------------------------
section "7. Connectivity"
# ---------------------------------------------------------------------------
if ( cd "$REPO_ROOT" && docker compose -f "$COMPOSE_FILE" ps --services 2>/dev/null | grep -q postgres ); then
  if ( cd "$REPO_ROOT" && docker compose -f "$COMPOSE_FILE" exec -T postgres \
        pg_isready -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-postgres}" >/dev/null 2>&1 </dev/null ); then
    pass "PostgreSQL reachable and accepting connections"

    # Migration state: a schema behind the image is a silent outage.
    PENDING="$( cd "$REPO_ROOT" && docker compose -f "$COMPOSE_FILE" exec -T postgres \
      psql -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -tAc \
      "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL;" 2>/dev/null </dev/null | tr -d '[:space:]' )"
    APPLIED="$( cd "$REPO_ROOT" && docker compose -f "$COMPOSE_FILE" exec -T postgres \
      psql -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -tAc \
      "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;" 2>/dev/null </dev/null | tr -d '[:space:]' )"
    EXPECTED="$(find "${REPO_ROOT}/packages/database/prisma/migrations" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l | tr -d '[:space:]')"

    if [ "${PENDING:-0}" = "0" ]; then
      pass "no failed/rolled-back migrations"
    else
      fail "${PENDING} failed or rolled-back migration(s) present"
    fi
    if [ "${APPLIED:-0}" = "${EXPECTED:-0}" ]; then
      pass "migrations up to date (${APPLIED}/${EXPECTED})"
    else
      warn "applied migrations (${APPLIED:-?}) != repository migrations (${EXPECTED:-?}) — the migrate container must run before api/worker start"
    fi
  else
    warn "PostgreSQL not reachable (expected if the stack is not running yet)"
  fi

  if ( cd "$REPO_ROOT" && docker compose -f "$COMPOSE_FILE" exec -T redis redis-cli ping 2>/dev/null </dev/null | grep -q PONG ); then
    pass "Redis reachable"
  else
    warn "Redis not reachable (expected if the stack is not running yet)"
  fi
else
  warn "stack is not running — connectivity and migration checks skipped"
fi

# ---------------------------------------------------------------------------
section "8. Host capacity (target: 2 vCPU / 8 GB / 100 GB)"
# ---------------------------------------------------------------------------
CPU_COUNT="$(nproc 2>/dev/null || echo 0)"
if [ "$CPU_COUNT" -ge 2 ]; then pass "CPU cores: ${CPU_COUNT}"; else warn "only ${CPU_COUNT} CPU core(s) detected (2 expected)"; fi

if [ -r /proc/meminfo ]; then
  MEM_TOTAL_MB=$(( $(awk '/MemTotal/ {print $2}' /proc/meminfo) / 1024 ))
  MEM_AVAIL_MB=$(( $(awk '/MemAvailable/ {print $2}' /proc/meminfo) / 1024 ))
  if [ "$MEM_TOTAL_MB" -ge 7500 ]; then pass "RAM total: ${MEM_TOTAL_MB} MB"; else warn "RAM total ${MEM_TOTAL_MB} MB (8 GB expected)"; fi
  # The compose limits sum to ~5.6 GB; below ~2 GB free at deploy time the
  # stack has no room to start alongside whatever is already running.
  if [ "$MEM_AVAIL_MB" -ge 2000 ]; then pass "RAM available: ${MEM_AVAIL_MB} MB"; else fail "only ${MEM_AVAIL_MB} MB RAM available — need >= 2000 MB free to start the stack"; fi
else
  warn "cannot read /proc/meminfo (not Linux?) — memory not checked"
fi

DISK_AVAIL_GB="$(df -Pk "$REPO_ROOT" 2>/dev/null | awk 'NR==2 {print int($4/1048576)}')"
if [ -n "$DISK_AVAIL_GB" ]; then
  # Images (~2 GB) + database + backups + logs need real headroom.
  if [ "$DISK_AVAIL_GB" -ge 20 ]; then pass "disk available: ${DISK_AVAIL_GB} GB"; else fail "only ${DISK_AVAIL_GB} GB disk free — need >= 20 GB for images, database, backups and logs"; fi
else
  warn "could not determine free disk space"
fi

# ---------------------------------------------------------------------------
section "9. Ports"
# ---------------------------------------------------------------------------
if command -v ss >/dev/null 2>&1; then
  for PORT in 80 443; do
    if ss -ltn 2>/dev/null | grep -q ":${PORT} "; then
      warn "port ${PORT} is already in use — Caddy will fail to bind unless that is Caddy itself"
    else
      pass "port ${PORT} is free"
    fi
  done
else
  warn "ss not available — port availability not checked"
fi

# ---------------------------------------------------------------------------
echo
echo "==========================================================="
printf ' %s  %s  %s\n' "$(green "PASS: ${PASS_COUNT}")" "$(yellow "WARN: ${WARN_COUNT}")" "$(red "FAIL: ${FAIL_COUNT}")"
echo "==========================================================="

if [ "$FAIL_COUNT" -gt 0 ]; then
  echo "Preflight FAILED — resolve every FAIL before deploying."
  exit 1
fi
if [ "$WARN_COUNT" -gt 0 ]; then
  echo "Preflight passed with warnings — review each one before proceeding."
  exit 0
fi
echo "Preflight passed."
exit 0
