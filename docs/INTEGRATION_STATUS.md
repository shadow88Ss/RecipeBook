# Integration Status

Checked 2026-11-30 from a Claude cloud session. "Connector" = a tool Claude can call directly; "CI" = used from GitHub Actions with a repository secret.

| Integration | State | What works now | What is missing |
|---|---|---|---|
| GitHub | Working | Clone, fetch, push to `claude/*` branches, read commits and check runs, issues via `gh api`. Repo is **public** (D-003). Default branch `claude/new-session-f6oon7`. | The cloud proxy blocks the `actions/*` API, so Claude reads CI results through commit check runs instead. |
| GitHub Actions | Configured | `.github/workflows/ci.yml`: API + mobile gate, Docker build, DEV deploy (only after both pass), smoke tests, failure issue. Runs on every push to `claude/**` and every pull request. | Secrets `RENDER_DEPLOY_HOOK_URL` (DEV deploys) and `EXPO_TOKEN` (EAS). Without them those jobs skip with a warning. |
| Render | Connector working | Workspace **MyRecipeBook**, web service `RecipeBook` (`srv-daut69p7lnhs739rsfpg`, Docker, root `api/`, Singapore, auto-deploy off). Claude can list deploys, read logs and confirm the live commit. CI deploys through the service's own deploy hook (decision below). Workspace "My Workspace" is empty. | Branch switched to `claude/project-thread-qnj5ra` by the owner (2026-11-30). Deploy hook secret pending. |
| Supabase | Connector working on DEV | Reconnected 2026-11-30: project `MyRecipeBook-DEV` (`psundpxqgiknxnjudmxv`, Singapore) is the DEV database. Old project `RecipeBook` (`rdngndqmucgulljzjmip`, other org) is empty and unused. A Supabase GitHub integration is installed on the repo (check run "Supabase Preview", skipped). | Migrations still need safaa's approval. From 2026-12-02 CI's `migrate-dev` job applies them on push to the DEV branch, only for migrations with an APPROVE review in `docs/db-reviews/` (db-reviewer agent, owner delegation 2026-12-07) and, while the `dev-database` environment keeps its required reviewer, after the owner's tap. First run 2026-12-06 (9387123, run 47666543078): connected with `DEV_DB_PASSWORD`, nothing pending, DEV unchanged at 51 migrations / 20261130120000 (checked via connector). |
| Expo / EAS | Working (stage A) | Project `@ssdhanhanis-team/myrecipebook` (`89e9165c-…`) linked in `mobile/app.config.ts`; robot `EXPO_TOKEN` set 2026-12-06. CI `eas-update` publishes each DEV deploy to EAS Update (channel `preview`, iOS) and prints the Expo Go link; first publish 2026-12-06 (60c254b). `eas.json` build profiles unchanged; `eas-preview` build only on `[eas-build]`. | Apple Developer account, real bundle id and a native runtime policy for stage B (D-004). |
| Sentry | Not configured | — | Not in the codebase. Adding it is a new third-party service: needs owner approval (free Developer plan exists). EAS Observe is an alternative already tied to Expo. |
| Playwright | Available in cloud container | Chromium + Playwright preinstalled in Claude cloud sessions. | The app is iOS/Android only (no web target), so Playwright fits only a future web admin. Not used for the mobile app. |
| Maestro | Flow written, not run | `mobile/.maestro/smoke-launch.yaml` (launch → Sign in visible). | Needs an installed build on a simulator: EAS Workflows (`type: maestro`) once EAS is linked, or a Mac. |
| Recipe sites | Blocked in Claude containers | — | Live import checks run on DEV (via the app) or from GitHub Actions. |

## DEV environment facts
- DEV API: https://recipebook-xvd3.onrender.com (unreachable from Claude containers; reachable from GitHub Actions).
- Live DEV commit: 908de2b since 2026-11-30 16:28Z (deploy `dep-dc6q7tbl550s73b5a200`); before that 395b2ee (13A.1). Render branch: `claude/project-thread-qnj5ra`.
- Deploy: `scripts/ci/render-deploy-hook.sh` calls the deploy hook with `?ref=<sha>` and waits until a new instance serves `/health`; Claude then confirms the live commit with the Render connector and records it. `scripts/ci/smoke-dev.sh` then checks anonymous behaviour; `api/tests/integration/smokeContract.api.test.ts` keeps the script and the app in agreement.

## Secrets (names only, never values)
| Name | Where | Set by | Used for |
|---|---|---|---|
| `RENDER_DEPLOY_HOOK_URL` | GitHub → Settings → Secrets and variables → Actions | owner | DEV deploy from CI (service-scoped) |
| `EXPO_TOKEN` | same | owner (robot user, set 2026-12-06) | EAS Update publish (`eas-update` job) and builds from CI |
| `DEV_DB_PASSWORD` | GitHub → Settings → Environments → `dev-database` (environment secret, required reviewer: owner) | owner | `migrate-dev` job applies approved migrations to the DEV database only (`scripts/ci/apply-dev-migrations.sh`). The DEV API never uses the DB password, so resetting it does not affect DEV. Never a production credential. |
| API server env (Supabase URL/keys, provider keys) | Render service → Environment | owner (already set) | DEV API |
| `EXPO_PUBLIC_*` (public) | EAS → project → Environment variables, "preview" | owner or Claude via EAS | mobile builds |

## Decision: Render deploy hook instead of an API key (2026-11-30)
- A deploy hook is tied to one service and can only start a deploy of that service; `?ref=<sha>` deploys an exact commit. An API key reaches the whole workspace (even a "Deploys: Run" scoped key can view and roll back deploys of every service).
- Trade-off: with a hook, CI cannot read the deploy's status or commit. CI therefore waits for a new instance (fresh `/health` uptime) and runs smoke tests; the exact live commit is confirmed by Claude through the Render connector, which the owner already authorized.
- Caveat (Render docs): deploying a specific commit by hook turns off auto-deploy, which is already off for this service.
- The hook URL is a credential: stored only as a GitHub secret, never printed; regenerate it in Render if exposed.

## Making the repository private: impact
- CI keeps working. Private repositories on GitHub Free get 2,000 Actions minutes a month; a full run here measured 2m API + 1m20s mobile + a few seconds for deploy/smoke (run on ad0a003); GitHub rounds each job up to whole minutes, so about 5 billed minutes per run, roughly 400 runs a month. Deploys that wait for Render add up to ~15 minutes when they run.
- Render, Supabase and the Claude GitHub App keep access if they were installed for all repositories or for this one; Render may need "RecipeBook" ticked in its GitHub app settings if it was limited to public repos. Check by running a deploy after the change.
- Public links to files in the repo stop working for anyone not signed in as the owner.

## Owner setup checklist (everything Claude cannot do itself)
1. ~~Render branch → `claude/project-thread-qnj5ra`~~ done by the owner 2026-11-30; 908de2b deployed and live.
2. ~~GitHub secret `RENDER_DEPLOY_HOOK_URL`~~ added by the owner 2026-11-30 (repository secret). An empty GitHub Environment of the same name was also created and can be deleted (Settings → Environments). Original step: copy the Deploy Hook from Render → RecipeBook → Settings → Deploy Hook; paste it in GitHub → repo Settings → Secrets and variables → Actions → New repository secret. Enables automatic DEV deploys after CI passes.
3. ~~**Supabase connector** on the account that owns the DEV database (or send the DEV project ref, the `xxxx` in `https://xxxx.supabase.co`). Unblocks D-002.~~ Done 2026-11-30.
4. **Expo**: follow `docs/EAS_SETUP_PLAN.md` stage A (free).
5. **Apple Developer Program** (99 USD/year) only for stage B. Owner decision.
6. **Decisions**: make the repo private (D-003); approve Sentry free plan or use EAS Observe; provide or approve the missing specs (D-007).

## Live check (DEV sweep), 2026-12-26
- Job: `.github/workflows/live-check.yml` (`workflow_dispatch` once the file is on the default branch; from any `claude/*` branch through `ci.yml` when the pushed commit message contains `[live-check]`). Never on every push; independent of `migrate-dev` and `deploy-dev`; checks the API that is live on DEV.
- No secrets: it signs up a throwaway account (`livecheck+<time>-<random>@example.com`, random password, both masked in logs) through Supabase with the app's public key, runs website import > recipe nutrition > meal plan > grocery list > shopping view, then signs in again (step-up) and deletes the account with `DELETE /v1/account`. The job summary holds only recipe hosts, counts and nutrition figures.
- Recipe pages (defaults, changeable at "Run workflow"): allrecipes.com pancakes, simplyrecipes.com guacamole, cookieandkate.com lentil soup, loveandlemons.com hummus, bbcgoodfood.com pancakes. Pass needs 3 imports.
- Nutrition sanity bounds (plausibility only, no policy): `scripts/ci/live-check/sanity.mjs` (energy per serving 0–2,500 kcal; each macro 0–250 g; sodium ≤ 10,000 mg; Atwater 4/4/9 within 35 %; per serving × servings = whole; one line ≤ 5 kg; at least one calculated ingredient).
- State: **blocked (D-020)**: DEV requires email confirmation, so the job stops before signing up.

### Live check account: owner steps (option 1, recommended, about 1 minute)
1. On the iPhone, open supabase.com/dashboard and sign in.
2. Open the project **MyRecipeBook-DEV**.
3. Tap **Authentication**, then **Sign In / Providers**, then **Email**.
4. Turn **Confirm email** off and tap **Save**.
5. Tell Claude "done". Claude re-runs the live check and reports the table.
Turn it back on before any outside tester uses DEV. Production will always confirm email.

