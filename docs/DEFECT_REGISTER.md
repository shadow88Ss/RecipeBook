# Defect Register

Each entry: ID · found · severity (critical / high / medium / low) · status (open / in progress / fixed-offline / fixed-DEV / closed) · owner agent · root cause · fix · regression test · verification (who, how, evidence).
A defect is closed only after the fix is deployed to DEV (where it applies) and QA, not the author, verified it.

| ID | Found | Sev | Status | Owner | Summary |
|---|---|---|---|---|---|
| D-001 | 2026-11-30 | high | open (owner step) | devops-release | Render DEV still runs 395b2ee (13A.1, branch `claude/project-thread-keonmk`); 13B (e0f0f42) was never deployed, although earlier notes said it was. |
| D-002 | 2026-11-30 | high | open (owner step) | db-engineer | The Supabase connector reaches only project `rdngndqmucgulljzjmip`, which is empty (no app tables, no migrations, no users). The DEV database the API uses is in another Supabase account/org, so DEV SQL cannot run autonomously yet. |
| D-003 | 2026-11-30 | high | open (owner decision) | security-auditor | The GitHub repository is **public**, while the project is treated as private. Code, specs and CI logs are world-readable. No secrets found in tracked files (only `.env.example`). |
| D-004 | 2026-11-30 | medium | open | devops-release | No EAS project is linked (`extra.eas.projectId` missing) and bundle ids are placeholders, so cloud iOS builds cannot run yet. |
| D-005 | 2026-11-07 | medium | fixed-offline (DEV pending D-001/D-002) | nutrition-validator → backend-dev | Ingredient matcher misses: "extra virgin" olive oil, "bicarbonate of soda", crumbled feta, cherry tomatoes, "lemon, juiced". |
| D-006 | 2026-11-30 | low | open | devops-release | `/health` reports no build/commit id. Deploy verification uses the Render deploy API's live commit instead (no API change needed). |
| D-007 | 2026-11-30 | medium | open (owner input) | tech-lead | Most specs named in 00_Master §26 are not in the repo (01–28, 31, 32, 34–36). |
| D-008 | 2026-11-30 | medium | closed | qa-engineer → backend-dev | Integration tests fail on a fresh Postgres (CI): parallel files race to create cluster roles (`duplicate key … pg_authid_rolname_index`, `anon`). |

## Details

### D-001 Render DEV is on an old commit
- Evidence: Render connector, service `srv-daut69p7lnhs739rsfpg`, live deploy `dep-dbukirc9v7es738s4sf0` = commit 395b2ee, branch `claude/project-thread-keonmk`, auto-deploy off.
- Root cause: the branch switch to the 13B branch was never saved in Render.
- Fix: owner sets Render branch to `claude/project-thread-qnj5ra` (one time). CI then deploys each green commit by id and checks the live commit.
- Verification: pending.

### D-002 DEV Supabase not reachable by connector
- Evidence: `list_projects` returns one project; `information_schema.tables` has only auth/storage/realtime/vault/extensions schemas; `auth.users` = 0.
- Fix: owner reconnects the Supabase connector with the account that owns the DEV project, or tells Claude the project ref from Render's `SUPABASE_URL`.

### D-003 Public repository
- Risk: product specs and internal docs are public; CI logs are public. Mitigation in CI: no secret values are printed.
- Fix: owner decides; making it private is a GitHub setting (Settings → General → Danger Zone → Change visibility). Private repos get 2,000 free Actions minutes per month on GitHub Free.

### D-005 Matcher misses
- From Layer 13B offline recipe tests (report `layer13b-ingredient-nutrition-report.md`).
- Reproduced 2026-11-30 with `foodSearchTerm` + `rankCandidates`: "extra virgin olive oil" → term "virgin olive oil" → partial_name; "bicarbonate of soda" → term "bicarbonate soda" → no candidates; "crumbled feta cheese" → "crumbled" kept as a food word → partial_name; "cherry tomatoes" → "cherry" not in the USDA name → partial_name.
- Root cause: the search term drops "extra" and "of" before the synonym table runs, so the synonyms for "extra virgin" and "bicarbonate of soda" never matched; "crumbled" was missing from both noise-word lists; no synonym for cherry/grape tomatoes (SR Legacy has one raw red tomato).
- Fix: synonyms tolerate the stripped forms; "crumbled" is a preparation word; cherry/grape tomatoes map to tomatoes (nutrition-validator: SR Legacy has no separate cherry-tomato entry).
- "1 lemon, juiced" was already fixed in e0f0f42 (edible_portion_uncertain, never auto-linked); now pinned by a test.
- Regression tests: 8 new cases in `api/tests/unit/ingredientNutritionMatch.test.ts`; 5 fail on the old code, all pass on the fix.
- Note: "baking soda" exists in DEV only after USDA script 2 is applied.
- Verification: offline full suite; DEV check pending deploy.

### D-008 Test database role race on a fresh cluster
- Found by the first GitHub Actions runs (2 of 3 API runs failed in `layer8b.api.test.ts` → `rebuildTestDatabase`). Never seen locally because a reused cluster already has the roles.
- Root cause: `auth-shim.sql` / `supabase-default-privileges.sql` use `if not exists … create role`, a check-then-create that is not atomic across connections; roles are cluster-wide while each test file has its own database.
- Fix: `ensureClusterRoles` in `api/tests/helpers/testDb.ts` creates the roles first in the shared admin database under an advisory lock.
- Regression test: `api/tests/integration/testDbClusterRoles.test.ts` (8 concurrent callers, fresh role names). The old pattern under the same race gave 5 of 8 failures (23505 / 42710).
- Verification: full suite on a freshly initialised local cluster (1184 pass / 14 skipped), then GitHub Actions run on ad0a003: API job green.
