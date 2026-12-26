# Privacy Completion — Gap Report

2026-11-30, branch `claude/project-thread-qnj5ra`. Gap report only: closing these gaps changes schema and authorization, so it needs the owner's approval (00_Master §34, CLAUDE.md).

Sources: 00_Master §14–15; `33_Security_and_Privacy.md` §2.4, §4, §5 (which supersede `fragments/DATA_EXPORT.md`, `ACCOUNT_DELETION.md`, `CONSENT_MANAGEMENT.md`); `37_Authentication_and_Login.md` §6.

## What exists
- RLS on every table, guardian/child scopes, pediatric carve-out, append-only `audit_event`.
- `profile.deleted_at` column (immutable through the API; no workflow sets it).
- Child-feature consent through `guardian_authorization.consented_at` / `revoked_at` (append-only history).
- Logger redacts secret-like fields; request bodies and health data are kept out of logs.
- No AI training use of user data.

## Gaps
| # | Requirement | Spec | Current state | Proposed work |
|---|---|---|---|---|
| P1 | Account deletion on verified request, with downstream cleanup | 33 §4, Master §14.1 | No endpoint, no workflow, no mobile entry | `DELETE /v1/account` (step-up auth) → durable job: delete/anonymize per the §4 table, revoke sessions, delete Supabase auth user; mobile "Delete account" in More |
| P2 | Profile deletion (adult; guardian-verified for child) | 33 §4 | `deleted_at` unused; API deliberately has no DELETE | `DELETE /v1/profiles/{id}` → same job scoped to one profile |
| P3 | Data export (account, profile, guardian-initiated child export) | 33 §4 | None | `POST /v1/account/exports` → job builds JSON per §4 "Export behavior" column; download link via Supabase Storage signed URL, short expiry |
| P4 | Step-up reauthentication for delete/export | 33 §2.4, 37 §6 | Not implemented | Require a recent `auth_time` / re-entered password before P1–P3 |
| P5 | Terms/privacy consent at sign-up | 37 §2 | Not captured | Record consent version + time at first sign-in |
| P6 | Granular opt-ins (notifications, wearables, cycle/pregnancy) | 33 §5 | Child features only | Build with each feature (all are Future scope) |
| P7 | Raw import content retention window | Master §14.4, 33 §4 | No purge; duration not set | Owner picks a duration (suggest 30 days); scheduled purge of `raw_content`/`ai_extraction` |
| P8 | Log retention documented | Master §14.5 | Render default | Document Render log retention; set before production |

## Decisions needed from the owner
1. Approve P1–P5 as the next privacy layer (schema + API + mobile).
2. Deletion style: hard delete (recommended for a consumer app) or irreversible anonymization.
3. Raw import retention duration (P7).

## Status 2026-12-01 (branch `claude/privacy-account-controls`)
safaa approved P1–P5 with hard delete on 2026-11-30. Built (automated verification only):
- P1 account deletion: `DELETE /v1/account` with `{confirm:"DELETE"}` → `delete_my_account()` deletes every owned profile's data, recipes, import jobs, grants, nulls the account's id on audit rows (audit rows themselves are kept), deletes the account and the Supabase auth user, all in one transaction. Refuses with 409 if another account's data references it (D-009). Mobile: More → Your data → Delete account (type DELETE + password).
- P3 export (account level, synchronous JSON): `GET /v1/account/export` → `export_my_account_data()`. Mobile shares it through the iOS share sheet. Guardian-initiated child export is not built.
- P4 step-up: both need a sign-in within 5 minutes (`amr` timestamp in the JWT); the app re-signs in with the password first.
- P5 consent: `account_consent` table, `GET/POST /v1/account/consents`; the app blocks until the current Terms and Privacy versions (2026-11-30) are accepted. **The document text itself is still needed from safaa**; the screen says so.
- Not built: P6–P8 (P2 built 2026-12-06, see below).
- Migration `20261130120000_privacy_account_controls.sql` needs safaa's approval before it is applied to DEV, and must be applied **before** the PR is merged (the app skips the consent check only when the API has no consent route at all).
- 2026-12-02 07:05Z: migration applied to DEV (owner ran the repo file in the DEV SQL editor after approving; the Supabase connector's confirmation prompt could not reach the phone). History row 20261130120000 recorded by Claude. Independent QA agent verified on DEV, read-only: 22/22 structural checks, grants (anon none; authenticated only the 3 user-facing functions and SELECT/INSERT on account_consent), audit trigger now calls audit_event_guard, prevent_mutation still on its 8 other tables, row counts unchanged. Verification level: DEV (structure only; delete/export not exercised on DEV).
- 2026-12-02 07:10Z: PR #4 merged into `claude/project-thread-qnj5ra` (4749dcb) after green CI; CI `deploy-dev` deployed it to Render DEV and smoke tests passed. Verification level: DEV (deploy + anonymous smoke); signed-in flows not yet exercised on DEV or iPhone.

## Status 2026-12-06 — P2 profile deletion (branch `claude/privacy-profile-deletion`)
Built, automated verification only (local Postgres 16 migration chain + API tests). Not on DEV.
- `DELETE /v1/profiles/{id}` with `{confirm:"DELETE"}` → `delete_my_profile(p_profile_id)` (migration `20261206120000_privacy_profile_deletion.sql`). Hard delete of one Profile the caller's Account owns: every profile-scoped table (same list and order as `delete_my_account()`, which is unchanged), all guardian grants on a child Profile including revoked ones (§4), recipes authored under the Profile, import jobs requested under it (raw content and AI extraction cascade). One transaction.
- Step-up: sign-in within 5 minutes (P0401 → 403 `reauthentication_required`), checked before anything else.
- Ownership only (`profile.account_id`): a guardian grant of any scope is not ownership (DB P0404; API 403 for a grant holder who can already see the Profile, 404 for everyone else). Child deletion is by the owning Account (the guardian of record), guardian-verified through the step-up.
- Self profile: the schema has no "primary profile" column; provisioning creates one adult Profile for the account holder. The Account's **last adult Profile** is refused (P0422 → 422 `use_account_deletion`): removing it is account deletion.
- Shared records: if another Profile or Account depends on a record of this Profile (e.g. a personalized variant or logged meal of its recipe), the whole deletion is rolled back (P0409 → 409 `profile_has_shared_records`), as D-009. Historical records of others are never rewritten.
- Audit: existing rows untouched (no FK to profile); one new `profile_deleted` row, payload `{profile_kind}` only.
- **Needs safaa's approval** before the migration is applied to DEV, and it must be applied before the branch is merged (the API calls the new function).
- Mobile (2026-12-06, automated only — jest; not on DEV, not checked on iPhone): Profile tab > "Delete this profile" opens `delete-profile`, which deletes the Profile selected when it opened. Same steps as account deletion: password re-entered and re-signed in first, "DELETE" typed to enable, password cleared afterwards. Messages per answer: 403 `reauthentication_required` (confirm password again), plain 403 (shared with you, not yours), 404, 409 `profile_has_shared_records`, 422 `use_account_deletion` (points to More > Your data). The action is hidden only for an adult Profile not seen as `full_management` (never the caller's own); child Profiles always show it and the server decides. After 204 the Profile is dropped from the cached list, its cached data removed, the list re-read, and the app switches to the account's own adult Profile (else the only one left, else the profile chooser). The API client now maps 422 to a non-retryable `unprocessable` kind (before: generic, retryable `server`) and keeps `details.reason` only when it is a machine token.

- 2026-12-06: independent QA found D-010 (direct REST delete on `profile` skipped P2's rules; pre-existing). Fixed in the same P2 migration (revoke DELETE, drop `profile_delete_managed`). The app also hides "Delete this profile" on the account's last adult profile. QA adversarial tests (10) and D-010 tests (3) pass. Verification: automated. Migration awaits owner approval; after merge CI's `migrate-dev` waits for the owner's Approve tap, then deploys.
- 2026-12-06 16:15Z: PR #5 merged (ffb8db4); owner approved the `migrate-dev` run; migration 20261206120000 applied to DEV and API deployed (smoke passed). Checked on DEV via connector: latest migration 20261206120000; direct DELETE on profile revoked; old policy gone; function grants correct; counts unchanged (account 5, profile 5, meal_log 8, recipe 4, audit_event 41, food 233). Verification: DEV (structure); delete flow not exercised on DEV or iPhone.
- 2026-12-07: owner checked on iPhone (Expo Go, DEV): More > Your data renders and **Download my data** worked. Verification: iPhone (P3 export). Profile deletion not testable on the phone yet: every DEV account has one adult profile and neither the app nor the API can add a profile.

## Status 2026-12-26 — follow-ups without owner input (branch `claude/privacy-followups`)
Automated verification only; nothing applied to DEV.
- **Guardian consent text version (F6, D-022):** built (migration 20261226120000 + API + app). The grant row now records which consent text version the guardian accepted. Needs the db-reviewer's review before CI may apply it.
- **PATCH unchanged birth date (D-021):** fixed in the API.
- **D-009:** rule proposed in `docs/DEFECT_REGISTER.md` (anonymise shared recipe versions, named standard: PDPL art. 15 / GDPR art. 17 and recital 26). Owner picks option A or B.

### P8 Log retention (documented 2026-12-26)
What is logged: the API logs request id, method, path, status and timing (pino); secret-like fields are redacted; request bodies, names, dates of birth and nutrition content are never logged (tests: `profiles.create.api.test.ts` "logging", logger redaction tests). Where logs live and for how long (vendor defaults, from each vendor's published plan limits at the time of writing; to be confirmed in each dashboard before production):

| System | What it holds | Retention today | Set by |
|---|---|---|---|
| Render (DEV API, workspace MyRecipeBook) | API stdout/stderr | Plan-dependent: Hobby 7 days, Professional 14 days, Organization/Enterprise 30 days. No log stream configured, so nothing is copied elsewhere. | Render plan; a log stream to another service would need owner approval |
| Supabase DEV (database, auth, API gateway logs) | Postgres, auth and PostgREST request logs | Plan-dependent (Free: 1 day; Pro: 7 days) | Supabase plan |
| GitHub Actions | CI logs and job summaries (no secrets or personal data printed; repo is public, D-003) | 90 days (GitHub default; settable 1–90 days for a public repo) | Repo setting |
| `audit_event` table | Security/privacy events (payload without names or health data) | Indefinite today; 33 §4 needs a schedule before production | Owner decision before production |

Before production (Master §14.5): choose and set the production log retention explicitly, and an `audit_event` retention schedule. Proposal: application logs 30 days, audit events 2 years. No recognised standard fixes these numbers for a consumer nutrition app, so the owner decides.

### P7 Raw import retention: proposal for the owner (not built)
- Standard basis: storage limitation (UAE PDPL art. 5; GDPR art. 5(1)(e)); Master §14.4 and 33 §4 say the window must be bounded and also consider copyright (a raw page is the site's copyrighted content). No standard sets the number.
- Proposal: keep `raw_content` and `ai_extraction` of an import for **30 days** after the import ends (long enough to re-check an extraction or answer a complaint), **7 days** for failed imports; the saved recipe and the `url_source` identity stay. A daily scheduled purge deletes only rows past the window (insert-only principle is not affected: these are operational rows, not nutrition history). Needs: the owner's duration, then a migration (db-reviewer) and a scheduled job.

### Consent document text: what the owner needs to provide (draft outline only)
The app already asks for Terms and Privacy acceptance (version 2026-11-30) and shows a guardian consent text (version 2026-12-07), but the Terms and Privacy documents themselves are missing. A privacy notice under UAE PDPL should cover at least: who the controller is and how to contact them; what data is collected (account, profiles including children, nutrition and health context, imported recipes); why (providing the app's features only; no AI training, Master §14.6); who receives it (Supabase and Render as processors, Singapore region, so a cross-border transfer); how long it is kept (P7, P8 above); the user's rights (access/export, correction, deletion, withdrawing consent) and how to use them in the app; children's data and guardian consent; how to complain (UAE Data Office). The owner (or a lawyer) writes or approves the final wording; Claude can draft it on request.
