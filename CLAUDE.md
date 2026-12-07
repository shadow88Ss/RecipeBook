# MyRecipeBook — instructions for Claude

MyRecipeBook is an AI nutrition platform: an Expo (React Native) app in `mobile/`, a TypeScript Express API in `api/`, and Supabase Postgres (migrations + RLS) in `supabase/migrations/`. Work is delivered in numbered layers.

## Authority
1. `docs/00_Master.md` (wins over everything)
2. other `docs/*.md` and `docs/fragments/*.md`
3. this file and `.claude/agents/*`

The owner (safaa) is the product owner, works from an iPhone, and is in Asia/Dubai time. Manual steps for the owner are written one step at a time, phone-first.

## Team
Agent definitions live in `.claude/agents/`: tech-lead (orchestrator), backend-dev, mobile-dev, db-engineer, nutrition-validator, qa-engineer, devops-release, security-auditor, ux-reviewer, db-reviewer (decides DEV database changes for the owner). The tech lead plans and assigns; independent tasks run in parallel in separate worktrees; QA verifies work it did not write.

## Tracking (keep current in the same commit as the work)
- `docs/AUTONOMOUS_DEVELOPMENT_PLAN.md` — how work flows, backlog order
- `docs/PRODUCT_COMPLETION_MATRIX.md` — every requirement and its true status
- `docs/DEFECT_REGISTER.md` — every defect, root cause, fix, regression test, verification
- `docs/INTEGRATION_STATUS.md` — GitHub, Render, Supabase, Expo/EAS, Sentry, Playwright, Maestro, Actions
- `docs/RELEASE_READINESS.md` — release gate
- Layer reports also go to the project's shared `reports/` folder when working in a Claude project.

## Branches
- Never push to the default branch `claude/new-session-f6oon7` or to `claude/beautiful-goldberg-a8tbod` (the approved line) without the owner's words approving it. Never force-push, rebase or reset shared branches.
- Work on the session's own `claude/*` branch. The current integration branch is `claude/project-thread-qnj5ra`; it contains every other branch.
- Agents may open pull requests (owner-approved 2026-11-30). Agents never merge into the authoritative branch (`claude/beautiful-goldberg-a8tbod`) or the default branch; the owner merges.
- One owner per task, one branch (or worktree) per task. Before starting, check open PRs and the defect register's Owner column so two agents never change the same files at once. Integrate onto `claude/project-thread-qnj5ra` only after CI is green.

## Quality gate (run before any push that claims "done")
API (`api/`):
```
npm ci && npm run typecheck && npm run lint && npx vitest run && npm run build
```
Integration tests need Postgres 16 on 127.0.0.1:5432 with password `test_local_only_pw` (override with `TEST_DATABASE_ADMIN_URL`). In a cloud container:
```
B=/usr/lib/postgresql/16/bin; mkdir -p /var/tmp/pgtest && chown postgres /var/tmp/pgtest
su postgres -c "$B/initdb -D /var/tmp/pgtest/data -U postgres && $B/pg_ctl -D /var/tmp/pgtest/data -o '-h 127.0.0.1 -p 5432' -l /var/tmp/pgtest/log start"
su postgres -c "psql -h 127.0.0.1 -c \"alter user postgres password 'test_local_only_pw'\""
```
The integration suite applies the whole migration chain to a fresh database, so it is also the migration check.

Mobile (`mobile/`):
```
npm ci && npm run typecheck && npm run lint && npx jest --ci
EXPO_PUBLIC_APP_ENV=development EXPO_PUBLIC_API_BASE_URL=https://api.ci.invalid EXPO_PUBLIC_SUPABASE_URL=https://ci.supabase.invalid EXPO_PUBLIC_SUPABASE_ANON_KEY=sb_publishable_ci_placeholder npx expo export --platform ios --output-dir /tmp/expo-export
```
GitHub Actions (`.github/workflows/ci.yml`) runs the same gate on every push to a `claude/*` branch and on every pull request.

## Definition of done
A feature or fix is done only when: requirements are met; build passes; relevant tests pass (with a regression test for every fix); it is deployed to DEV and the live commit is checked; and QA (not the author) confirmed the behaviour. Label evidence honestly: offline, DEV live, or phone (only if the owner tested on a device). Never weaken, skip or delete tests, suppress errors, or report results that did not happen.

## Verification levels (always label which one)
- **Automated**: local tests and GitHub Actions CI.
- **DEV**: checked against the deployed DEV API or DEV database (smoke job, connectors, live imports).
- **iPhone**: the owner tested on a physical device. Only the owner can provide this.
A defect whose fix needs a physical-device check stays open (status `awaiting iPhone check`) until the owner confirms it, however green the automated results are.

## Governance (owner rules, 2026-11-30)
- Every change must pass CI before it is eligible for deployment; the deploy job runs only after the API and mobile jobs pass.
- Protect historical nutrition records and existing user data: no rewriting of logged meals, snapshots, measurements or audit rows; data loads are insert-only with a dry run first.
- Minimum permissions for every integration (service-scoped Render deploy hook, not an account API key; least-privilege workflow `permissions`).
- Credentials only in approved secret stores (GitHub Actions secrets, Render env vars, EAS secrets). Never in source, logs, reports or chat. DEV and future production credentials are separate; production secrets are never added to DEV stores or given to development agents.
- The defect register records severity, owner, root cause, fix commit and verification evidence (with its level) for every defect.

## Database changes: db-reviewer decides for the owner (owner rule 2026-12-07)
The owner delegated DEV database decisions: "an agent to cross check between database changes and consistency without breaking any future expansion or existing build which will decide on behalf of me".
- Every migration or RLS change is reviewed by the `db-reviewer` agent (never its author) before it is merged into the DEV branch. Its review lives in `docs/db-reviews/<version>.md`.
- `Verdict: APPROVE` replaces the owner's approval for DEV. CI's `migrate-dev` refuses to apply any migration without that review file.
- The reviewer escalates to the owner (verdict ESCALATE) for production, destroying existing user data, nutrition calculation policy, product choices with no recognised standard, and real customer data.

## Product defaults follow recognised standards (owner rule 2026-12-07)
"I need standards apply to common defaults such as age." Common defaults follow a named recognised standard instead of asking the owner, and the decision record names it. Examples: a child is under 18 (UAE Federal Law 3/2016 "Wadeema", UN Convention on the Rights of the Child); a parent or guardian consents for a child and only necessary child data is collected (UAE PDPL, Federal Decree-Law 45/2021; 00_Master §10.1). Ask the owner only when no standard exists and the choice changes what the app does.

## Owner approval required (stop and ask)
- Database changes the db-reviewer escalates, and applying data loads to DEV after their dry run
- Nutrition calculation policies (how amounts, servings, nutrients or food mappings are calculated or assumed)
- Any production deploy or production database action
- Destructive database operations (DROP, TRUNCATE, broad DELETE/UPDATE)
- New paid services or higher spend limits
- Major architecture or product-scope changes, and everything in 00_Master §34
- Access to real customer health data
- App Store / Play Store publication or TestFlight external testing
Routine development, testing, debugging and non-destructive DEV operations do not need approval.

## Secrets
Never ask for credentials in chat. Never commit `.env*` (only `.env.example`). Secrets live in GitHub Actions secrets, Render environment variables and EAS secrets, set by the owner in those dashboards. The mobile app only ever receives `EXPO_PUBLIC_*` public values. Production credentials are not given to development agents.

## Environments
- DEV API: Render web service `RecipeBook` (workspace MyRecipeBook), Docker, root `api/`, auto-deploy off. URL https://recipebook-xvd3.onrender.com.
- DEV database: the Supabase project the DEV API points at (see `docs/INTEGRATION_STATUS.md`).
- No production environment exists yet.
- Cloud containers cannot reach recipe sites or the Render URL; live checks run in GitHub Actions (the `deploy-dev` job in `ci.yml`) or through the Render/Supabase connectors.
