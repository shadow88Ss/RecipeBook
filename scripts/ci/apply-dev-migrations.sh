#!/usr/bin/env bash
# Applies pending Supabase migrations to the DEV database only.
#
# Runs in GitHub Actions in the `dev-database` environment, which holds the
# DEV_DB_PASSWORD secret and (owner rule) needs the owner's approval before
# the job starts. The password is passed through PGPASSWORD and never printed.
#
# A migration is "pending" when its version is in supabase/migrations/ but not
# in supabase_migrations.schema_migrations on DEV. Each one runs in its own
# transaction together with its schema_migrations row, so a failure leaves
# DEV exactly as it was before that file. Out-of-order migrations (a pending
# version older than the newest applied one) stop the job before anything runs.
set -euo pipefail

: "${DEV_DB_PASSWORD:?DEV_DB_PASSWORD secret is not set}"
REF="${DEV_SUPABASE_REF:?}"
REGION="${DEV_SUPABASE_REGION:?}"
MIG_DIR="${MIGRATIONS_DIR:-supabase/migrations}"

export PGPASSWORD="$DEV_DB_PASSWORD" PGUSER="postgres.$REF" PGDATABASE="${PGDATABASE:-postgres}" PGPORT="${PGPORT:-5432}" PGSSLMODE="${PGSSLMODE:-require}" PGCONNECT_TIMEOUT=15
unset DEV_DB_PASSWORD

# Supabase's session pooler host is aws-0-<region> or aws-1-<region>.
# DEV_DB_HOST_OVERRIDE exists only for testing this script locally.
unset PGHOST
for host in ${DEV_DB_HOST_OVERRIDE:-} "aws-0-$REGION.pooler.supabase.com" "aws-1-$REGION.pooler.supabase.com"; do
  if PGHOST="$host" psql -XAtqc 'select 1' >/dev/null 2>&1; then export PGHOST="$host"; break; fi
done
if [ -z "${PGHOST:-}" ]; then
  echo "::error::Could not connect to the DEV database pooler for project $REF (check the DEV_DB_PASSWORD secret)."
  exit 1
fi
echo "Connected to DEV project $REF via $PGHOST as $(psql -XAtqc 'select current_user')"

q() { psql -X -v ON_ERROR_STOP=1 -Atq "$@"; }

applied=$(q -c 'select version from supabase_migrations.schema_migrations order by version')
latest_applied=$(printf '%s\n' "$applied" | tail -n1)

pending=()
for f in $(ls "$MIG_DIR"/*.sql | sort); do
  base=$(basename "$f" .sql); version=${base%%_*}
  if ! printf '%s\n' "$applied" | grep -qx "$version"; then pending+=("$f"); fi
done

if [ ${#pending[@]} -eq 0 ]; then
  echo "No pending migrations. DEV is at $latest_applied."
  exit 0
fi

REVIEW_DIR="${REVIEW_DIR:-docs/db-reviews}"
for f in "${pending[@]}"; do
  base=$(basename "$f" .sql); version=${base%%_*}
  # Owner rule 2026-12-07: only migrations the db-reviewer approved go to DEV.
  if ! grep -qx 'Verdict: APPROVE' "$REVIEW_DIR/$version.md" 2>/dev/null; then
    echo "::error::$base has no approving review ($REVIEW_DIR/$version.md with 'Verdict: APPROVE'). Nothing was applied."
    exit 1
  fi
  if [[ "$version" < "$latest_applied" ]]; then
    echo "::error::$base is older than the newest applied migration ($latest_applied). Out-of-order migrations need a manual decision; nothing was applied."
    exit 1
  fi
done

counts_sql="select 'account', count(*) from public.account union all select 'meal_log', count(*) from public.meal_log union all select 'recipe', count(*) from public.recipe union all select 'audit_event', count(*) from public.audit_event union all select 'food', count(*) from public.food"
echo "Row counts before:"; q -F ' ' -c "$counts_sql" || true

for f in "${pending[@]}"; do
  base=$(basename "$f" .sql); version=${base%%_*}; name=${base#*_}
  echo "Applying $base"
  q --single-transaction -f "$f" \
    -c "insert into supabase_migrations.schema_migrations (version, name) values ('$version', '$name')"
  echo "Applied $base"
done

echo "Row counts after:"; q -F ' ' -c "$counts_sql" || true
echo "DEV is now at $(q -c 'select max(version) from supabase_migrations.schema_migrations')."
