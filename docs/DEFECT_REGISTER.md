# Defect Register

Fields: ID · found · severity (critical / high / medium / low) · status · owner agent · fix commit · verification (level: automated / DEV / iPhone, and evidence).
Statuses: open · in progress · awaiting approval · fixed (automated) · fixed (DEV) · awaiting iPhone check · closed.
Rules (owner, 2026-11-30): a defect is closed only with verification evidence at the level it needs; anything that needs a physical-device check stays `awaiting iPhone check` until the owner confirms it. QA verifies work it did not write.

| ID | Found | Sev | Status | Owner | Fix commit | Verification | Summary |
|---|---|---|---|---|---|---|---|
| D-001 | 2026-11-30 | high | fixed (DEV) | devops-release | 908de2b (contains 13B e0f0f42) | DEV: owner set Render branch to `claude/project-thread-qnj5ra`; deploy `dep-dc6q7tbl550s73b5a200` live 2026-11-30 16:28Z on commit 908de2b (Render connector); API started (`API listening`, jwks). Smoke: CI run on the next push. 13B behaviour on a phone still needs the owner's iPhone check (tracked under Layer 13B, not this defect). | Render DEV ran an old commit; 13B never deployed. |
| D-002 | 2026-11-30 | high | closed | db-engineer | — (owner reconnected connector) | DEV: connector lists MyRecipeBook-DEV `psundpxqgiknxnjudmxv`, 50 migrations, USDA load applied through it | Supabase connector is not connected to the real DEV database. |
| D-003 | 2026-11-30 | high | open (owner step) | security-auditor | — | GitHub API: `visibility: public` | Repository is public. |
| D-004 | 2026-11-30 | medium | partly fixed: EAS project linked + Expo Go updates (stage A) 2026-12-06; iOS builds still need Apple Developer (stage B) | devops-release | 01bb665, 60c254b | Automated: EAS Update published 2026-12-06. iPhone: pending owner. | No EAS project linked; iOS cloud builds impossible yet. |
| D-005 | 2026-11-07 | medium | awaiting approval | nutrition-validator → backend-dev | b0cc420 (held: reverted on the DEV branch in 49b5743; PR branch `claude/d005-ingredient-matcher`) | Automated: 8 regression cases, 5 fail on old code, full suite green in CI on b0cc420 | Matcher misses: extra virgin olive oil, bicarbonate of soda, crumbled feta, cherry/grape tomatoes. Changes food mappings = nutrition calculation policy → owner approval. |
| D-006 | 2026-11-30 | low | open | devops-release | — | — | `/health` has no commit id; the live commit is confirmed through the Render connector. |
| D-007 | 2026-11-30 | medium | open (owner input) | tech-lead | — | — | Most specs named in 00_Master §26 are missing from the repo. |
| D-008 | 2026-11-30 | medium | closed | qa-engineer → backend-dev | ad0a003 | Automated: regression test (old pattern 5/8 failures); fresh-cluster local run 1184 pass; CI API job green on ad0a003 | Test DB role race on a fresh Postgres cluster. Test-only; no device check needed. |
| D-009 | 2026-12-01 | medium | open (by design, owner decision later) | backend-dev | — | Automated: `privacy.account.api.test.ts` shared-records case (rollback, nothing deleted) | Account deletion refuses (409) when the account's rows are referenced by another account's data (e.g. a recipe another account copied, or a shared child profile). Needs a support process or an anonymise rule before release. |
| D-010 | 2026-12-06 | high | fixed, verified DEV 2026-12-06 | qa-engineer → tech-lead | PR #5 (fix commit on `claude/privacy-profile-deletion`) | Automated (offline, local Postgres 16, full migration chain): `api/tests/integration/privacy.profile.directDelete.test.ts` 3/3 FAIL on e06ad92 (reproduces), 3/3 PASS after the fix. Pre-existing on DEV since the RLS layer. DEV 2026-12-06 (connector, after owner-approved migrate-dev run 47671002221): `authenticated` has no DELETE on profile, policy `profile_delete_managed` gone, `delete_my_profile(uuid)` executable by authenticated only, row counts unchanged. | Privacy P2: `delete_my_profile()` enforces owner-only, step-up sign-in, last-adult rule and an audit row, but `authenticated` still has DELETE on `profile` with policy `profile_delete_managed` (scope = full_management), so a direct Supabase REST delete skips all of them — a non-owning full_management guardian can hard-delete a child profile. |
| D-011 | 2026-12-07 | low | fixed, awaiting iPhone check | mobile-dev | claude/fix-back-titles | iPhone (owner, Expo Go, 2026-12-07): back button on More > Your data read "(tabs)". Fix automated: `mobile/__tests__/appLayout.test.tsx` fails without the fix, passes with it. | Screens pushed over the tab group used the group's route name as the iOS back title; app stack now shows the chevron only (`headerBackButtonDisplayMode: 'minimal'`). |
| D-012 | 2026-12-07 | high | fixed (automated), awaiting db-review and DEV | tech-lead (found) → db-engineer | branch `claude/add-profile-db` (migration 20261207120000) | Automated (offline, local Postgres 16, full migration chain): `api/tests/integration/profile.create.lockdown.test.ts` 6/10 FAIL on bde3b0d (reproduces), 10/10 PASS with the fix. DEV: not applied (needs db-reviewer APPROVE, then migrate-dev). | Direct Supabase REST inserts skip the child-profile rules: `authenticated` could INSERT into `profile` (a child with no consent, grant, audit row or age check; no profile cap) and into `guardian_authorization`, whose bootstrap policy did not require `guardian_account_id = auth.uid()`, so a child's creator could grant ANY other account access to the child (33 §2.5 allows only a self-grant). |
| D-013 | 2026-12-07 | medium | fixed (automated) | tech-lead (found) → backend-dev | branch `claude/add-profile-api` | Automated (offline, local Postgres 16, full migration chain): `api/tests/integration/profiles.create.api.test.ts` — the null case returned 500 before the fix (reproduced), the age cases returned 200 before the fix (3 tests failed); all pass after. Unit: `api/tests/unit/profileCreate.test.ts` (age rule, 29 February). DEV: pending deploy. | `PATCH /v1/profiles/:id` with `date_of_birth: null` on a child returned 500 (unmapped CHECK 23514), and PATCH let a child get an 18+ date of birth or an adult an under-18 one. |
| D-018 | 2026-12-07 | medium | fixed (automated), before merge | security-auditor (found, F3) → backend-dev | branch `claude/add-profile-idem` | Automated (offline, local Postgres 16, full migration chain): `api/tests/integration/profiles.create.api.test.ts` ("D-018" cases) 2/2 FAIL on b3de20c (reproduces), PASS with the fix; unit `api/tests/unit/idempotency.test.ts` (no body stored, resource gone, TTL, LRU cap, key format, mobile key format). DEV: pending deploy. | `POST /v1/profiles` idempotency store kept the whole 201 body (a child's name and date of birth) forever in an unbounded Map, so a replay after the Profile was deleted returned the deleted child's data (33 §4); the `Idempotency-Key` header had no length or format limit. |

## Details

### D-001 Render DEV is on an old commit
- Evidence: Render connector, service `srv-daut69p7lnhs739rsfpg`, live deploy `dep-dbukirc9v7es738s4sf0` = commit 395b2ee, branch `claude/project-thread-keonmk`, auto-deploy off.
- Root cause: the branch switch to the 13B branch was never saved in Render.
- Fix: owner sets Render branch to `claude/project-thread-qnj5ra` (one time). CI then deploys each green commit by id and checks the live commit.
- Verification: pending.

### D-002 DEV Supabase not reachable by connector
- Evidence: `list_projects` returns one project; `information_schema.tables` has only auth/storage/realtime/vault/extensions schemas; `auth.users` = 0.
- Fix: owner reconnects the Supabase connector with the account that owns the DEV project, or tells Claude the project ref from Render's `SUPABASE_URL`.
- Resolved 2026-11-30 16:52Z: safaa reconnected the connector; it now sees org `vzwnxvkyishgrussoskl` with project `MyRecipeBook-DEV` (`psundpxqgiknxnjudmxv`). Identified as the app's DEV DB by name, the full migration chain (latest 20261101120000) and the 179 USDA foods script 1's earlier dry run saw. Verification level: DEV.

### D-003 Public repository
- Risk: product specs and internal docs are public; CI logs are public. Mitigation in CI: no secret values are printed.
- Fix: owner decides; making it private is a GitHub setting (Settings → General → Danger Zone → Change visibility). Private repos get 2,000 free Actions minutes per month on GitHub Free.

### D-005 Matcher misses
- Reproduced 2026-11-30: "extra virgin olive oil" → term "virgin olive oil" → partial_name; "bicarbonate of soda" → term "bicarbonate soda" → no candidates; "crumbled feta cheese" → partial_name; "cherry tomatoes" → partial_name.
- Root cause: the search term drops "extra" and "of" before the synonym table runs; "crumbled" missing from the noise-word lists; no cherry/grape tomato mapping (SR Legacy has one raw red tomato).
- Proposed fix b0cc420. Policy points for the owner: (1) cherry and grape tomatoes use "Tomatoes, red, ripe, raw"; (2) "bicarbonate of soda" = baking soda; (3) "extra virgin" olive oil = olive oil. "1 lemon, juiced" stays held for confirmation (already in e0f0f42).
- After approval: merge the PR into `claude/project-thread-qnj5ra`, deploy to DEV, check a live import; iPhone check of the import review screen by the owner.

### D-008 Test database role race on a fresh cluster
- Found by the first GitHub Actions runs (2 of 3 API runs failed in `layer8b.api.test.ts` → `rebuildTestDatabase`). Never seen locally because a reused cluster already has the roles.
- Root cause: `auth-shim.sql` / `supabase-default-privileges.sql` use `if not exists … create role`, a check-then-create that is not atomic across connections; roles are cluster-wide while each test file has its own database.
- Fix: `ensureClusterRoles` in `api/tests/helpers/testDb.ts` creates the roles first in the shared admin database under an advisory lock.
- Regression test: `api/tests/integration/testDbClusterRoles.test.ts` (8 concurrent callers, fresh role names). The old pattern under the same race gave 5 of 8 failures (23505 / 42710).
- Verification: full suite on a freshly initialised local cluster (1184 pass / 14 skipped), then GitHub Actions run on ad0a003: API job green.

## DEV data loads
- 2026-11-30 16:55Z, approved by safaa on a decision card: USDA script 1 (`1-bootstrap-supplement.sql`) and script 2 (`2-staples.sql`) applied to DEV through the Supabase connector. Before: 179 foods, 596 servings, 3,724 nutrient values. After script 1: 4,073 values (+349). After script 2: 233 foods, 233 aliases, 743 servings, 5,294 values (+54 / +147 / +1,221). Insert only; nothing existing changed.
- Value check: md5 of every loaded nutrient value (1,570) and serving (147) read back from DEV equals the md5 computed from the script files. Verification level: DEV.

### D-010 Direct DELETE on `profile` bypasses the P2 deletion rules

**Fix (2026-12-06):** migration 20261206120000 also drops policy `profile_delete_managed` and revokes DELETE on `profile` from `authenticated`, so `delete_my_profile()` / `delete_my_account()` are the only deletion paths. No API or app code deleted profiles directly. Privilege test updated (120 → 119 table privileges).
- Found by: qa-engineer, 2026-12-06, independent review of branch `claude/privacy-profile-deletion` (e06ad92).
- Reproduction (offline): fresh database from the whole migration chain; as role `authenticated` with only a `sub` claim (no recent sign-in), `delete from profile where id = <child>` by an account holding a `full_management` grant but not owning the child deletes 1 row; its weight measurements cascade away; no `audit_event` row is written. The owner can delete the account's last adult profile the same way. `delete_my_profile()` itself refuses all three cases correctly (P0404 / P0401 / P0422).
- Root cause: `20260825121100_rls_account_auth_profile.sql` grants `delete on profile to authenticated` and creates `profile_delete_managed` (`profile_access_scope(id) = 'full_management'`). P2 (`20261206120000`) added the controlled path but left the direct one open; `layer12a1.privileges.test.ts` pins `profile: SELECT,INSERT,UPDATE,DELETE`.
- Fix (proposed, needs owner approval — RLS/grant change): revoke DELETE on `profile` from `authenticated` and drop `profile_delete_managed`, so `delete_my_profile()` / `delete_my_account()` are the only deletion paths; update the privileges test.
- Regression test: `api/tests/integration/privacy.profile.directDelete.test.ts` (states the requirement; fails until fixed). Branch `claude/qa-profile-deletion`.
- Verification: pending. Level so far: automated (offline) reproduction only.

### D-012 Direct inserts bypass child-profile rules; bootstrap grant not limited to self
- Found by: tech-lead, 2026-12-07, while planning "Add a profile" (read-only analysis); reproduced by db-engineer the same day.
- Reproduction (offline): fresh database from the whole chain up to bde3b0d; as role `authenticated` with account A's claims, `insert into profile (account_id, display_name, is_child, date_of_birth) values (A, …, true, '2020-01-01')` succeeds (no consent, grant, extension, audit row or age rule); an adult insert succeeds with no cap. As the creator of a child, `insert into guardian_authorization (guardian_account_id = <another account>, granted_by_account_id = <self>, …)` succeeds, so the other account gains `full_management` on the child.
- Root cause: `20260825121100_rls_account_auth_profile.sql` grants INSERT on `profile` and `guardian_authorization` to `authenticated` with policy `profile_insert_self` (only `account_id = auth.uid()`); `20260825122000_rls_no_cross_guardian_admin.sql` narrowed the grant policy to "bootstrap" (`granted_by_account_id = auth.uid()` and the caller created the child) but never checked who the guardian is.
- Fix (migration `20261207120000_create_my_profile.sql`, needs db-reviewer APPROVE before DEV): `ALTER POLICY guardian_authorization_insert_bootstrap` adds `guardian_account_id = auth.uid()`; INSERT on `profile` and `guardian_authorization` revoked from `authenticated`. Profiles are created only by `create_my_profile()` (same migration: consent, age, recent sign-in, cap, grant, extension and audit row in one transaction) and by sign-up provisioning (`handle_new_auth_identity()`, a SECURITY DEFINER trigger, unaffected). No API or app code inserted into either table. `profile_insert_self` is left (inert without the grant; nothing dropped). Privilege test updated (119 → 117 table privileges).
- Side effect: a guardian who revokes their own grant can no longer re-grant it from the client; re-authorization belongs to the future guardian workflow (33 §2.5).
- Regression tests: `api/tests/integration/profile.create.lockdown.test.ts` (direct inserts denied; bootstrap for another account denied by the policy even with INSERT re-granted; sign-up provisioning by a role with no public-table privilege still creates one adult profile).
- Verification: automated (offline) only. DEV: pending db-review and migrate-dev.

### D-013 PATCH profile date of birth: 500 on a child's null, and no age rule
- Found by: tech-lead, 2026-12-07 (side finding in the "Add a profile" plan); age part raised by db-reviewer in the review of 20261207120000. Reproduced by backend-dev the same day.
- Reproduction (offline): fresh database from the whole chain; as the creator of a child, `PATCH /v1/profiles/<child> {"date_of_birth": null}` → 500 INTERNAL_ERROR (CHECK `profile_child_requires_dob`, SQLSTATE 23514, had no mapping). `PATCH` with a date making the child 18 or over, or an adult under 18, → 200.
- Root cause: `profilePatchSchema` accepts `date_of_birth: null` for every profile (it cannot know `is_child`), and `ProfileService.updateProfile` passed any database error through; no age rule existed outside `create_my_profile()`.
- Fix: `updateProfile` reads the (immutable) `is_child` after the scope check and applies the create rules (`dateOfBirthViolation`, UTC "today", same 18-year cutoff as Postgres including 29 February): 400 `date_of_birth_required` / `date_of_birth_in_future`, 422 `child_age_out_of_range` / `adult_age_out_of_range`. 23514 is also mapped to 400 as a second line. No migration; a database trigger enforcing the same rule is a planned follow-up (db-engineer).
- Regression tests: `api/tests/integration/profiles.create.api.test.ts` ("D-013" cases), `api/tests/unit/profileCreate.test.ts`.
- Verification: automated (offline). DEV: pending deploy. No device check needed (API-only), but the app's edit-profile screen should show the reason messages (mobile, later).

### D-018 Idempotency store keeps deleted child's data; unbounded store and key
- Found by: security-auditor (finding F3, medium), 2026-12-07, review of branch `claude/add-profile` (b3de20c) before merge. Never on DEV.
- Reproduction (offline): create a child Profile with `Idempotency-Key: K`, delete it (`DELETE /v1/profiles/{id}`), repeat the create with the same key and body: 201 with the deleted child's `display_name` and `date_of_birth`. A 256-character (or any) key was accepted and stored.
- Root cause: `api/src/lib/idempotency.ts` stored the full response body in a process-wide `Map` with no TTL or size cap and replayed it verbatim; the header value was used as-is in the key.
- Fix: the store keeps only `{ requestFingerprint, status, resourceId }`; the route supplies a replay loader (`IdempotencyReplay`) that re-reads the Profile through the caller's RLS-scoped `getProfile`; a vanished Profile is `409 CONFLICT` `idempotency_resource_gone` with no data. `InMemoryIdempotencyStore` has a 24 h TTL and a 10,000-entry LRU cap. The key must be 1–255 characters of `[A-Za-z0-9_-]`, else `400 VALIDATION_ERROR` `invalid_idempotency_key`. Documented in `docs/30_API.md` §35.
- Regression tests: `api/tests/integration/profiles.create.api.test.ts` ("D-018" cases: replay after deletion leaks nothing; invalid key 400 and nothing created; 255-character key accepted), `api/tests/unit/idempotency.test.ts` ("D-018" cases).
- Verification: automated (offline). DEV: pending deploy. Mobile: no change needed for normal use (new key per submit; the key format passes); `idempotency_resource_gone` falls to the app's generic conflict message.
