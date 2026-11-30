# Defect Register

Each entry: ID · found · severity (critical / high / medium / low) · status (open / in progress / fixed-offline / fixed-DEV / closed) · owner agent · root cause · fix · regression test · verification (who, how, evidence).
A defect is closed only after the fix is deployed to DEV (where it applies) and QA, not the author, verified it.

| ID | Found | Sev | Status | Owner | Summary |
|---|---|---|---|---|---|
| D-001 | 2026-11-30 | high | open (owner step) | devops-release | Render DEV still runs 395b2ee (13A.1, branch `claude/project-thread-keonmk`); 13B (e0f0f42) was never deployed, although earlier notes said it was. |
| D-002 | 2026-11-30 | high | open (owner step) | db-engineer | The Supabase connector reaches only project `rdngndqmucgulljzjmip`, which is empty (no app tables, no migrations, no users). The DEV database the API uses is in another Supabase account/org, so DEV SQL cannot run autonomously yet. |
| D-003 | 2026-11-30 | high | open (owner decision) | security-auditor | The GitHub repository is **public**, while the project is treated as private. Code, specs and CI logs are world-readable. No secrets found in tracked files (only `.env.example`). |
| D-004 | 2026-11-30 | medium | open | devops-release | No EAS project is linked (`extra.eas.projectId` missing) and bundle ids are placeholders, so cloud iOS builds cannot run yet. |
| D-005 | 2026-11-07 | medium | open | nutrition-validator | Ingredient matcher misses: "extra virgin" olive oil, "bicarbonate of soda", crumbled feta, cherry tomatoes, "lemon, juiced". |
| D-006 | 2026-11-30 | low | open | devops-release | `/health` reports no build/commit id. Deploy verification uses the Render deploy API's live commit instead (no API change needed). |
| D-007 | 2026-11-30 | medium | open (owner input) | tech-lead | Most specs named in 00_Master §26 are not in the repo (01–28, 31, 32, 34–36). |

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
- From Layer 13B offline recipe tests (report `layer13b-ingredient-nutrition-report.md`). Each needs a regression fixture before the fix.
