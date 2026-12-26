# Product Completion Matrix

Last audit: 2026-11-30, branch `claude/project-thread-qnj5ra` (contains every other branch).
Baseline on that commit (offline, cloud container): API 1176 tests pass / 14 skipped; mobile 214 pass; API typecheck, lint, build pass; mobile typecheck, lint, iOS bundle pass.

Status scale: **Missing** · **Partial** · **Built (offline)** = code + tests pass locally/CI, not checked live · **DEV-verified** = checked against the deployed DEV API/DB · **Phone-verified** = the owner tested on a device.
Scope: **Release** = approved for the first release (00_Master Phases 0–5 plus approved layers) · **Future** = later phase or not yet approved.

| # | Requirement | Scope | API / DB | Mobile | Status | Evidence / gap |
|---|---|---|---|---|---|---|
| 1 | Email sign-in, sessions, profile context | Release | Layers 3–4A, JWKS (12A.1) | sign-in, select-profile | Built (offline); live sign-in was checked in 12A.1 walkthrough on DEV | Google/Apple sign-in not configured (`oauthUnavailable`) |
| 2 | Profile management (profiles, goals, targets, clinician targets) | Release | profiles, goals, nutritionTargets, clinicianTargets, effectiveTarget | Profile tab | Built (offline) | Profile editing UI scope to confirm |
| 3 | Recipe create / edit / versions / variants | Release | recipes (12D) | recipes, recipe, recipe-edit | Phone-verified (12D/12E picker, 2026-10-21) | — |
| 4 | Website recipe import (schema.org) | Release | recipeImports, migration 20261101120000 (applied on DEV 2026-11-02) | recipe-import | Built (offline); DEV runs 13A.1 (395b2ee) | Live import on DEV not recorded; container cannot reach recipe sites |
| 5 | AI-assisted import (no schema, social, pasted text, screenshots) | Release (owner chose Option B, incremental) | — | — | Missing | Next import layer after 13B |
| 6 | Ingredient matching with confirmation | Release | foods search + suggester (13B) | confirm suggested foods (13A.1) | Built (offline) at e0f0f42; **not deployed** | Known misses: D-005 |
| 7 | USDA nutrition data (SR Legacy) | Release | usda ingestion + SQL-editor scripts | — | Built (offline); DEV load pending | D-001, D-002 |
| 8 | Calories, macros, sugar, sat fat, fiber, vitamins, minerals | Release | nutrient vocabulary + authority (Layers 5–6), nutrition service | per-ingredient & recipe nutrition | Partial | Micronutrient/fibre intelligence (Phase 7) is Future; values present where USDA has them |
| 9 | Serving-size calculations, unit conversion | Release | conversion engine (5A/5B) | serving pickers | Built (offline) | — |
| 10 | Meal planning (plans, days, meals, items, confirm) | Release | mealPlans (8A) | plan, plan-new, plan-item, meal-plan | Phone-verified for 12E picker; 12F walkthrough incomplete | — |
| 11 | Plan adherence and progress tracking | Release | progress, dailyTracker, planned-actual links (8B, 10A, 10B) | Progress tab | Built (offline) | Live check pending |
| 12 | Grocery list from plan, shopping state, purchases | Release | groceries (9A, 9B) | grocery, shopping (12F) | Built (offline); live walkthrough in progress | — |
| 13 | Food logging | Release | meals, dailyTracker | Log tab, log-item | Built (offline) | — |
| 14 | Barcode scanning and product logging | Release | products, externalProducts (11A–11D) | scan | Built (offline); external providers mock-verified only | Live provider check pending |
| 15 | Weight progress | Release | weightMeasurements (10A) | Progress | Built (offline) | — |
| 16 | Fitness / activity / energy | Future (Phase 6) | wearables tables only | — | Missing | Needs spec 14 |
| 17 | Wearable integrations | Future (Phase 6; approved providers TBD) | wearables tables + integrations admin (11C) | — | Partial (schema + admin only) | Needs spec 15 and provider approval |
| 18 | Privacy: consent, export, deletion, child data rules | Release | RLS everywhere, pediatric rules, audit_event | — | Partial | Merged to the DEV branch (PR #4, 4749dcb, deployed to DEV 2026-12-02; migration applied and verified structurally): account hard delete, data export, step-up sign-in (5 min), sign-up consent (P1, P3 account-level, P4, P5). Automated only. P2 profile hard delete (`DELETE /v1/profiles/{id}`, migration 20261206120000): merged (PR #5, ffb8db4) and on DEV since 2026-12-06 16:15Z (owner approved migrate-dev; migration applied and API deployed; verified on DEV structurally via connector: function grants, direct DELETE revoked; delete flow not exercised on DEV or iPhone); mobile entry (Profile tab > Delete this profile) built 2026-12-06, automated only. Still missing: consent document text, P6–P8. See `docs/PRIVACY_GAP_REPORT.md` |
| 19 | Platform admin and provider integrations | Release (ops) | admin/integrations (11C) | — | Built (offline) | — |
| 20 | Grocery shopping API readiness (UAE retailers) | Future | grocery model is retailer-neutral | — | Partial (design only) | No retailer adapter yet |
| 21 | AI coach, AI query, women's/family/child features | Future (Phases 8–9) | — | — | Missing | Specs not in repo |
| 22 | Release quality gate (clinical safety, acceptance criteria) | Release | — | — | Missing | Specs 34–36 not in repo |

Specs referenced by 00_Master §26 that are **not in the repository**: 01–28, 31, 32, 34–36. Only 00, 29, 30, 33, 37, 40 and `fragments/` exist. Requirements for rows marked "needs spec" come from the owner's layer prompts instead (D-007).

**2026-12-26 live verification sweep:** a DEV live-check job now exists for rows 4, 6, 10 and 12 (import > nutrition > plan > grocery, `.github/workflows/live-check.yml`). Its first run stopped before sign-up because DEV requires email confirmation (D-020), so none of these rows moved to DEV-verified.

**2026-12-26 privacy follow-ups (branch `claude/privacy-followups`, Built (offline)):** child consent now records the consent text version (D-022, migration 20261226120000 db-review APPROVE; server allow-list of consent text versions added after the security review); PATCH keeps an unchanged birth date (D-021); log retention documented (P8, `PRIVACY_GAP_REPORT.md`). Owner decisions drafted: P7 retention, D-009 rule, consent document text.

