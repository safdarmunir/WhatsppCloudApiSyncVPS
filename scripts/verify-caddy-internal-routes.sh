#!/usr/bin/env bash
#
# Proves, with real requests through a real Caddy process, that the
# production Caddyfile never proxies the API's worker-only /internal/*
# namespace — from either public hostname — while ordinary routes still pass.
#
#   ./scripts/verify-caddy-internal-routes.sh
#
# Parsing the Caddyfile is not evidence that the matcher does what it says,
# so this runs the UNMODIFIED infrastructure/caddy/Caddyfile in the same
# image docker-compose.production.yml deploys, in front of stub `api` and
# `web` upstreams that record every request they receive. A blocked case
# passes only if Caddy answered 404 itself AND the stub never saw the
# request. Every probe carries a unique marker so that check is exact.
#
# Needs: docker, curl. Touches nothing outside its own throwaway containers
# and network, which are removed on exit. Uses *.localhost site names, so
# Caddy serves them from its internal CA and never contacts an ACME server.

set -uo pipefail

# Git Bash on Windows rewrites arguments that look like POSIX paths.
export MSYS_NO_PATHCONV=1

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CADDYFILE="${CADDYFILE:-$REPO_ROOT/infrastructure/caddy/Caddyfile}"
CADDY_IMAGE="${CADDY_IMAGE:-$(awk '/^  caddy:/{f=1} f && /image:/{print $2; exit}' "$REPO_ROOT/docker-compose.production.yml")}"
RUN_ID="cv-caddy-verify-$$"
NETWORK="$RUN_ID"
STUB="$RUN_ID-stub"
EDGE="$RUN_ID-edge"
API_HOST="api.localhost"
WEB_HOST="app.localhost"
# A realistic-looking worker credential. The stub never checks it; what is
# under test is that Caddy refuses these paths even when one is presented.
FAKE_WORKER_SECRET="$(printf 'w%.0s' $(seq 1 48))"

PASS=0
FAIL=0
PROBE=0

cleanup() {
  docker rm -f "$EDGE" "$STUB" >/dev/null 2>&1
  docker network rm "$NETWORK" >/dev/null 2>&1
}
trap cleanup EXIT

pass() { PASS=$((PASS + 1)); printf '  [PASS] %s\n' "$1"; }
fail() { FAIL=$((FAIL + 1)); printf '  [FAIL] %s\n' "$1"; }

# Stub upstreams: one Caddy answering as both `api:4100` and `web:3100`,
# echoing a marker header and access-logging every request URI.
STUB_CADDYFILE='{
	admin off
	auto_https off
}
:4100 {
	log
	header X-Stub-Upstream api
	respond "stub api" 200
}
:3100 {
	log
	header X-Stub-Upstream web
	respond "stub web" 200
}'

echo "Caddy image: $CADDY_IMAGE"
docker image inspect "$CADDY_IMAGE" >/dev/null 2>&1 || docker pull "$CADDY_IMAGE" >/dev/null
echo "Caddy version: $(docker run --rm "$CADDY_IMAGE" caddy version)"

docker network create "$NETWORK" >/dev/null || exit 1
docker run -d --name "$STUB" --network "$NETWORK" --network-alias api --network-alias web \
  -e STUB_CADDYFILE="$STUB_CADDYFILE" "$CADDY_IMAGE" \
  sh -c 'printf "%s" "$STUB_CADDYFILE" > /tmp/Caddyfile && exec caddy run --config /tmp/Caddyfile --adapter caddyfile' \
  >/dev/null || exit 1

# The production Caddyfile, byte for byte, passed in through the environment
# (avoids host-path bind-mount differences between Linux and Docker Desktop).
docker run -d --name "$EDGE" --network "$NETWORK" -p 127.0.0.1::443 \
  -e CADDY_WEB_DOMAIN="$WEB_HOST" -e CADDY_API_DOMAIN="$API_HOST" -e CADDY_ACME_EMAIL=ops@example.com \
  -e EDGE_CADDYFILE="$(cat "$CADDYFILE")" "$CADDY_IMAGE" \
  sh -c 'printf "%s" "$EDGE_CADDYFILE" > /etc/caddy/Caddyfile && caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile' \
  >/dev/null || exit 1

EDGE_PORT="$(docker port "$EDGE" 443/tcp | head -1 | sed 's/.*://')"
if [ -z "$EDGE_PORT" ]; then
  echo "Could not determine the edge port."; docker logs "$EDGE"; exit 1
fi

# Wait for Caddy to serve the API site (internal certificate issuance).
for _ in $(seq 1 60); do
  code="$(curl -sk -o /dev/null -w '%{http_code}' --resolve "$API_HOST:$EDGE_PORT:127.0.0.1" "https://$API_HOST:$EDGE_PORT/health/live" 2>/dev/null)"
  [ "$code" = "200" ] && break
  sleep 1
done
if [ "${code:-}" != "200" ]; then
  echo "Edge Caddy never became ready."; docker logs "$EDGE" 2>&1 | tail -30; exit 1
fi

# probe <expect: blocked|proxied> <host> <method> <raw path, may contain ?query>
probe() {
  local expect="$1" host="$2" method="$3" raw="$4"
  PROBE=$((PROBE + 1))
  local marker="cvprobe$PROBE"
  local sep='?'
  case "$raw" in *\?*) sep='&' ;; esac
  local url="https://$host:$EDGE_PORT$raw${sep}marker=$marker"
  local headers status stub_header
  local method_args=(-X "$method")
  case "$method" in
    HEAD) method_args=(-I) ;;
    POST | PUT) method_args+=(--data '{}') ;;
  esac
  headers="$(curl -sk --path-as-is "${method_args[@]}" -o /dev/null -D - \
    --resolve "$host:$EDGE_PORT:127.0.0.1" \
    -H "authorization: Bearer $FAKE_WORKER_SECRET" -H 'content-type: application/json' \
    "$url" 2>/dev/null | tr -d '\r')"
  status="$(printf '%s\n' "$headers" | awk 'NR==1{print $2}')"
  stub_header="$(printf '%s\n' "$headers" | awk -F': ' 'tolower($1)=="x-stub-upstream"{print $2}')"
  local label="$method https://$host$raw"
  if [ "$expect" = blocked ]; then
    BLOCKED_MARKERS+=("$marker|$label")
    if [ "$status" = "404" ] && [ -z "$stub_header" ]; then
      pass "404, not proxied   $label"
    else
      fail "expected edge 404, got ${status:-no response} (upstream=${stub_header:-none})   $label"
    fi
  else
    PROXIED_MARKERS+=("$marker|$label")
    if [ "$status" = "200" ] && [ -n "$stub_header" ]; then
      pass "proxied to ${stub_header}       $label"
    else
      fail "expected proxied 200, got ${status:-no response} (upstream=${stub_header:-none})   $label"
    fi
  fi
}

BLOCKED_MARKERS=()
PROXIED_MARKERS=()
UUID="7d1f0d8e-3b7a-4c55-9a51-2f7b8f1c0a11"

echo
echo "API hostname — worker-only namespace must be refused at the edge"
probe blocked "$API_HOST" POST "/internal"
probe blocked "$API_HOST" POST "/internal/"
probe blocked "$API_HOST" POST "/internal/campaigns/sweep"
probe blocked "$API_HOST" POST "/internal/campaigns/webhooks/replay"
probe blocked "$API_HOST" POST "/internal/campaigns/$UUID/tick"
probe blocked "$API_HOST" POST "/internal/webhooks/events/$UUID/process"
probe blocked "$API_HOST" POST "/INTERNAL/campaigns/sweep"
probe blocked "$API_HOST" POST "/Internal/Campaigns/Sweep"
probe blocked "$API_HOST" POST "/iNtErNaL/webhooks/events/$UUID/process"
probe blocked "$API_HOST" POST "/internal/campaigns/sweep?force=1"
probe blocked "$API_HOST" POST "/internal?x=1"
probe blocked "$API_HOST" POST "//internal/campaigns/sweep"
probe blocked "$API_HOST" POST "///internal//campaigns/sweep"
probe blocked "$API_HOST" POST "/./internal/campaigns/sweep"
probe blocked "$API_HOST" POST "/health/../internal/campaigns/sweep"
probe blocked "$API_HOST" POST "/health/%2e%2e/internal/campaigns/sweep"
probe blocked "$API_HOST" POST "/%69nternal/campaigns/sweep"
probe blocked "$API_HOST" POST "/%49NTERNAL/campaigns/sweep"
probe blocked "$API_HOST" POST "/%69%6e%74%65%72%6e%61%6c/campaigns/sweep"
probe blocked "$API_HOST" POST "/internal%2Fcampaigns%2Fsweep"
probe blocked "$API_HOST" POST "/%2Finternal/campaigns/sweep"
probe blocked "$API_HOST" GET "/internal/campaigns/sweep"
probe blocked "$API_HOST" HEAD "/internal/campaigns/sweep"
probe blocked "$API_HOST" PUT "/internal/campaigns/sweep"
probe blocked "$API_HOST" OPTIONS "/internal/campaigns/sweep"

echo
echo "API hostname — public routes must still be proxied"
probe proxied "$API_HOST" GET "/health/live"
probe proxied "$API_HOST" GET "/health/ready"
probe proxied "$API_HOST" GET "/webhooks/meta/whatsapp?hub.mode=subscribe&hub.verify_token=t&hub.challenge=123"
probe proxied "$API_HOST" POST "/webhooks/meta/whatsapp"
probe proxied "$API_HOST" POST "/auth/login"
probe proxied "$API_HOST" GET "/admin/metrics"
probe proxied "$API_HOST" GET "/admin/ops/dead-letter"
probe proxied "$API_HOST" GET "/campaigns"
probe proxied "$API_HOST" GET "/internalization"
probe proxied "$API_HOST" GET "/internals/x"
probe proxied "$API_HOST" GET "/campaigns/internal"

echo
echo "App hostname — BFF paths into the internal namespace refused at the edge"
probe blocked "$WEB_HOST" POST "/api/backend/internal/campaigns/sweep"
probe blocked "$WEB_HOST" POST "/api/backend/internal"
probe blocked "$WEB_HOST" POST "/api/backend/INTERNAL/campaigns/sweep"
probe blocked "$WEB_HOST" POST "/API/Backend/Internal/campaigns/sweep"
probe blocked "$WEB_HOST" POST "/api/backend//internal/campaigns/sweep"
probe blocked "$WEB_HOST" POST "/api/backend/%69nternal/campaigns/sweep"
probe blocked "$WEB_HOST" POST "/api/backend/campaigns/../internal/campaigns/sweep"
probe blocked "$WEB_HOST" POST "/api/backend/internal/campaigns/sweep?x=1"

echo
echo "App hostname — ordinary web and BFF traffic must still be proxied"
probe proxied "$WEB_HOST" GET "/"
probe proxied "$WEB_HOST" GET "/login"
probe proxied "$WEB_HOST" GET "/api/backend/campaigns"
probe proxied "$WEB_HOST" POST "/api/backend/auth/login"
probe proxied "$WEB_HOST" GET "/api/backend/internalization"

echo
echo "Upstream access logs — no blocked probe may have reached a stub"
stub_log="$(docker logs "$STUB" 2>&1)"
# Positive control for the log check itself: every proxied probe must be
# found, otherwise "not found" below would prove nothing.
missing=0
for entry in "${PROXIED_MARKERS[@]}"; do
  printf '%s' "$stub_log" | grep -q "marker=${entry%%|*}\"" || { fail "proxied probe missing from upstream log: ${entry#*|}"; missing=1; }
done
[ "$missing" = 0 ] && pass "all ${#PROXIED_MARKERS[@]} proxied probes are visible in the upstream access log"
leaked=0
for entry in "${BLOCKED_MARKERS[@]}"; do
  if printf '%s' "$stub_log" | grep -q "marker=${entry%%|*}\""; then
    fail "upstream received blocked probe: ${entry#*|}"
    leaked=1
  fi
done
[ "$leaked" = 0 ] && pass "none of ${#BLOCKED_MARKERS[@]} blocked probes appear in the upstream access log"

echo
echo "Result: $PASS passed, $FAIL failed."
[ "$FAIL" -eq 0 ]
