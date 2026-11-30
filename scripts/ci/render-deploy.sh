#!/usr/bin/env bash
# Deploy one commit to the Render DEV service and wait until it is live.
# Needs RENDER_API_KEY and RENDER_SERVICE_ID in the environment. Never prints secrets.
# Bounded: at most 2 attempts, each waits at most ~12 minutes.
set -euo pipefail
COMMIT="${1:?commit sha}"
API=https://api.render.com/v1
auth=(-H "Authorization: Bearer ${RENDER_API_KEY:?}" -H "Accept: application/json")

for attempt in 1 2; do
  echo "Attempt $attempt: deploying ${COMMIT:0:7} to $RENDER_SERVICE_ID"
  deploy_id=$(curl -fsS -X POST "${auth[@]}" -H "Content-Type: application/json" \
    -d "{\"commitId\":\"$COMMIT\",\"clearCache\":\"do_not_clear\"}" \
    "$API/services/$RENDER_SERVICE_ID/deploys" | jq -r '.id')
  echo "Deploy id: $deploy_id"
  for _ in $(seq 1 72); do
    sleep 10
    body=$(curl -fsS "${auth[@]}" "$API/services/$RENDER_SERVICE_ID/deploys/$deploy_id")
    status=$(jq -r '.status' <<<"$body")
    case "$status" in
      live)
        live_commit=$(jq -r '.commit.id' <<<"$body")
        if [[ "$live_commit" != "$COMMIT" ]]; then
          echo "::error::Render went live with ${live_commit:0:7}, expected ${COMMIT:0:7}. Is the Render branch set to this branch?"
          exit 1
        fi
        echo "Live on DEV: ${live_commit:0:7}"
        exit 0 ;;
      build_failed|update_failed|canceled|deactivated|pre_deploy_failed)
        echo "::warning::Deploy $deploy_id ended with status $status"
        break ;;
      *) echo "  status: $status" ;;
    esac
  done
done
echo "::error::DEV deploy did not go live after 2 attempts"
exit 1
