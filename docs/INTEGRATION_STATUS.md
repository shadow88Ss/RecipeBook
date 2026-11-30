# Integration Status

Checked 2026-11-30 from a Claude cloud session. "Connector" = a tool Claude can call directly; "CI" = used from GitHub Actions with a repository secret.

| Integration | State | What works now | What is missing |
|---|---|---|---|
| GitHub | Working | Clone, fetch, push to `claude/*` branches, read commits and check runs, issues via `gh api`. Repo is **public** (D-003). Default branch `claude/new-session-f6oon7`. | The cloud proxy blocks the `actions/*` API, so Claude reads CI results through commit check runs instead. |
| GitHub Actions | Configured | `.github/workflows/ci.yml`: API + mobile gate, Docker build, DEV deploy, smoke tests, failure issue. Runs on push to `claude/**`. | Secret `RENDER_API_KEY` (for deploys) and `EXPO_TOKEN` (for EAS builds). Without them the jobs skip with a warning. |
| Render | Connector working | Workspace **MyRecipeBook**, web service `RecipeBook` (`srv-daut69p7lnhs739rsfpg`, Docker, root `api/`, Singapore, auto-deploy off). Claude can list deploys, read logs, trigger deploys, set env vars. Workspace "My Workspace" is empty. | Branch must be switched to `claude/project-thread-qnj5ra` (D-001). The connector cannot change the branch. |
| Supabase | Connector working, **wrong account** | Connector org `RecipeProject` has one project, `RecipeBook` (`rdngndqmucgulljzjmip`, Tokyo), restored from paused on 2026-11-30. It is empty. A Supabase GitHub integration is installed on the repo (check run "Supabase Preview", skipped). | Access to the real DEV project (D-002). |
| Expo / EAS | Connector available | `mobile/eas.json` profiles: development, development-simulator, preview (internal), testflight-internal (store build for internal TestFlight). CI job `eas-preview` queues a build when a commit message has `[eas-build]`. | EAS project not created/linked (no `extra.eas.projectId`), `EXPO_TOKEN` secret, Apple Developer account for iOS signing, real bundle id (D-004). |
| Sentry | Not configured | — | Not in the codebase. Adding it is a new third-party service: needs owner approval (free Developer plan exists). EAS Observe is an alternative already tied to Expo. |
| Playwright | Available in cloud container | Chromium + Playwright preinstalled in Claude cloud sessions. | The app is iOS/Android only (no web target), so Playwright fits only a future web admin. Not used for the mobile app. |
| Maestro | Flow written, not run | `mobile/.maestro/smoke-launch.yaml` (launch → Sign in visible). | Needs an installed build on a simulator: EAS Workflows (`type: maestro`) once EAS is linked, or a Mac. |
| Recipe sites | Blocked in Claude containers | — | Live import checks run on DEV (via the app) or from GitHub Actions. |

## DEV environment facts
- DEV API: https://recipebook-xvd3.onrender.com (unreachable from Claude containers; reachable from GitHub Actions).
- Live DEV commit on 2026-11-30: 395b2ee (13A.1).
- Deploy verification: `scripts/ci/render-deploy.sh` deploys a commit by id and fails unless Render's live commit equals it. `scripts/ci/smoke-dev.sh` then checks anonymous behaviour; `api/tests/integration/smokeContract.api.test.ts` keeps the script and the app in agreement.

## Secrets (names only, never values)
| Name | Where | Set by | Used for |
|---|---|---|---|
| `RENDER_API_KEY` | GitHub → Settings → Secrets and variables → Actions | owner | DEV deploy from CI |
| `EXPO_TOKEN` | same | owner | EAS builds from CI |
| API server env (Supabase URL/keys, provider keys) | Render service → Environment | owner (already set) | DEV API |
| `EXPO_PUBLIC_*` (public) | EAS → project → Environment variables, "preview" | owner or Claude via EAS | mobile builds |
