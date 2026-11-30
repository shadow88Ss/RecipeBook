#!/usr/bin/env bash
# Post-deploy smoke tests against the DEV API. No credentials are used: these
# check liveness and that protected routes refuse anonymous access.
set -euo pipefail
BASE="${1:?api base url}"
fail=0
check() { # name expected-status path
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 60 --retry 3 --retry-delay 10 --retry-all-errors "$BASE$3" || echo 000)
  if [[ "$code" == "$2" ]]; then echo "PASS $1 ($code)"; else echo "::error::FAIL $1: expected $2, got $code"; fail=1; fi
}
check "health is up"                     200 /health
check "profiles needs sign-in"           401 /v1/profiles
check "foods needs sign-in"               401 "/v1/foods?q=egg"
check "recipe imports needs sign-in"     401 /v1/profiles/00000000-0000-0000-0000-000000000000/recipe-imports
check "unknown route is 404"             404 /v1/does-not-exist
health=$(curl -fsS --max-time 30 "$BASE/health" || true)
echo "health body: $health"
jq -e '.status == "ok"' <<<"$health" >/dev/null || { echo "::error::health body is not status ok"; fail=1; }
exit $fail
