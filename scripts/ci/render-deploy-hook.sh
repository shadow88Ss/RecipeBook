#!/usr/bin/env bash
# Deploy one commit to Render DEV through the service's own deploy hook
# (service-scoped credential; no account API key). Waits until a new API
# instance is serving. The hook URL is a secret: it is never printed.
# Bounded: at most 2 hook calls; waits at most ~15 minutes in total.
set -euo pipefail
COMMIT="${1:?commit sha}"
BASE="${2:?api base url}"
HOOK="${RENDER_DEPLOY_HOOK_URL:?}"
case "$HOOK" in *\?*) sep='&' ;; *) sep='?' ;; esac

trigger() {
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "${HOOK}${sep}ref=${COMMIT}" || echo 000)
  echo "Deploy hook answered HTTP $code for ${COMMIT:0:7}"
  [[ "$code" =~ ^2 ]]
}

for attempt in 1 2; do
  started=$(date +%s)
  trigger || { echo "::warning::deploy hook call failed (attempt $attempt)"; sleep 30; continue; }
  for _ in $(seq 1 45); do
    sleep 20
    uptime=$(curl -fsS --max-time 20 "$BASE/health" 2>/dev/null | jq -r '.uptimeSeconds // empty' || true)
    elapsed=$(( $(date +%s) - started ))
    if [[ -n "$uptime" && "$uptime" -lt "$elapsed" ]]; then
      echo "New DEV instance is serving (uptime ${uptime}s, ${elapsed}s after the hook)."
      echo "Live commit is confirmed separately through the Render connector."
      exit 0
    fi
    echo "  waiting… (${elapsed}s)"
  done
  echo "::warning::no new instance within the wait window (attempt $attempt)"
done
echo "::error::DEV deploy of ${COMMIT:0:7} did not come up after 2 attempts"
exit 1
