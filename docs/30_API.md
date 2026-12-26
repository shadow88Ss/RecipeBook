# 30_API.md
# Phase 1 — API Architecture

**Status:** Phase 1 specification — API conventions and contracts. No endpoints are implemented yet.
**Authority:** Subordinate to `00_Master.md`. Where anything below appears to conflict with `00_Master.md`, the Master controls.
**Supersedes:** `API_ARCHITECTURE.md`, `ANALYTICS_API.md` (retained under `docs/fragments/` as historical source material; `API_ARCHITECTURE.md`'s REST/GraphQL wording is superseded by §2 below).

---

## 1. Purpose

This document fixes the API conventions every Phase 1+ service boundary must follow: style, versioning, validation, authorization, error/response shape, and idempotency. Module-specific endpoints (food logging, recipes, analytics, etc.) are defined in their own phase documents and must conform to this contract.

---

## 2. API Style

- **REST-first.** GraphQL is explicitly out of scope for the initial implementation (Master §3.4).
- Endpoints are versioned starting at `/v1`.
- Every service boundary — mobile ↔ backend, backend ↔ AI provider, backend ↔ third-party (wearables, barcode/product data) — has an explicit typed request/response schema. Internal TypeScript types alone are not a contract; they must be backed by runtime validation.

---

## 3. Runtime Validation

- All externally supplied or cross-boundary data is validated at the trust boundary using **Zod** (or an approved equivalent named by a specific module).
- "Externally supplied" includes, per Master §3.5: mobile input, imported web content, AI output, wearable data, barcode/product data, and third-party API responses. None of these are trusted unvalidated.
- Validation failures return a typed error response (§6), never an unhandled exception or a raw stack trace.

---

## 4. Authentication and Authorization

- Every private endpoint requires an authenticated Supabase Auth Account token. Unauthenticated requests to private data are rejected before any business logic runs.
- Profile-scoped endpoints additionally require an explicit `profile_id` supplied per the endpoint's contract (query param, path param, or body field as appropriate to the route).
- **The server MUST validate, on every profile-scoped request, that the authenticated Account is permitted to access the supplied `profile_id`** — via direct ownership (`Account 1..N Profile`) or, for a child profile, an active `GuardianAuthorization` record (see `29_Data_Model.md` §11). This check happens server-side on every request; it is never inferred from the client having previously been shown the profile, and never skipped because the client "already knows" the profile is theirs.
- **A client-supplied `profile_id` is never trusted by itself.** Supplying a `profile_id` the Account is not authorized for returns an authorization error, not a data leak and not a silent fallback to a default profile.
- No endpoint mints or accepts a separate authentication token per profile (Master §7.3). Profile context rides alongside the single Account token.

---

## 5. Versioned, Typed, Stable Contracts

- Path convention: `/v1/<resource>`. A breaking change to a resource's contract requires a new version segment or an explicit, documented migration plan — never an in-place silent breaking change to `/v1`.
- Request and response bodies are defined by an explicit schema (Zod) per endpoint, and that schema is the source of truth for both server-side validation and any generated/shared client types.
- Responses are typed at the field level — no endpoint returns an untyped/opaque blob for data the mobile client depends on.

---

## 6. Standard Response and Error Envelope

- Successful responses return the typed resource/result directly (or a typed wrapper if pagination/metadata is required — see §8).
- Error responses use a stable, consistent envelope across all endpoints: a stable machine-readable error code, a human-readable message safe to display or log, and no internal stack trace or implementation detail.
- Error categories map to the Master §18 status model where applicable (e.g. a food-match/import endpoint may return `needs_confirmation` as a defined outcome, not as an HTTP error — matching the canonical `needs_confirmation` naming used by `ImportJob.processing_status` and `AiExtraction.status` in `29_Data_Model.md` §7.3/§9).
- Distinct, stable error codes exist for at least: validation failure, unauthenticated, unauthorized (Account/Profile mismatch), not found, conflict/idempotency violation, retryable upstream failure, permanent upstream failure.

---

## 7. Idempotency

- Write operations that can be safely retried by the client (imports, wearable sync triggers, and any other operation backed by durable job state per Master §3.6/§12) accept an idempotency key and return the same logical result on retry rather than creating a duplicate resource.
- Import endpoints specifically key off `ImportJob.idempotency_key`, the parent `UrlSource.canonical_url`, and the attempt's `content_fingerprint`, per the finalized `UrlSource`/`ImportJob` split in `29_Data_Model.md` §7 — a repeated request for the same source resolves to the existing `UrlSource` and either the existing `ImportJob` (same idempotency key) or a new `ImportJob` against it (retry/re-import), never a duplicate `UrlSource` or `Recipe`.
- Wearable sync endpoints/workers use `WearableConnection.sync_cursor` and `(wearable_connection_id, provider_record_id)` upsert keys (per `29_Data_Model.md` §8) to guarantee idempotent ingestion.

---

## 8. Pagination

- List endpoints (food search, recipe search, and any other collection expected to grow, per the NFR performance requirement) support pagination. Cursor- or offset-based pagination is acceptable; the choice is fixed per-resource in that resource's own module spec, but every list endpoint must declare one explicitly rather than returning an unbounded result set.

---

## 9. Effective Target Endpoint Shape

Endpoints that expose the resolved nutrition target for a profile return the `EffectiveTargetResolver` output shape defined in `29_Data_Model.md` §4.1: per-field `value`, `source`, `source_reference`, plus `resolver_version` and `resolved_at` at the response level. This is computed fresh per request; it is not read from a continuously synced table.

A separate, explicit action creates an `EffectiveTargetSnapshot` (per `29_Data_Model.md` §4.2) when a caller needs to anchor a resolved target to an auditable event (a consumed meal, a finalized daily summary, a coach recommendation). Creating a snapshot never mutates or replaces a prior snapshot.

---

## 10. Observability and Safety

- Endpoints log structured, correlation-id-tagged events for request/job tracing, without logging full health records, child data, raw images, full imported captions/transcripts, tokens, or secrets (Master §31).
- AI-provider calls happen server-side only; no endpoint accepts or forwards an AI provider API key from the client (Master §3.7, §30).

---

## 11. Out of Scope for Phase 1

- Concrete endpoint-by-endpoint contracts for individual modules (food logging, recipe library, analytics, coaching, etc.) — those are defined in their respective phase documents and must conform to the conventions above.
- GraphQL, in any form.
- Actual route implementation, middleware code, or generated OpenAPI/schema artifacts — this document defines the contract rules those artifacts must satisfy, not the artifacts themselves.

---

## 12. Layer 4A Foundation (implemented)

Layer 4A (`api/`, TypeScript/Express) implements the reusable foundation this document leaves open. Feature endpoints (food logging, recipes, meal planning, imports, wearables, etc.) still conform to everything above; this section fixes the concrete shapes that were previously "cursor- or offset-based, chosen per-resource" or "a typed wrapper if required."

**Error envelope (§6):**
```json
{ "error": { "code": "VALIDATION_ERROR", "message": "...", "requestId": "...", "details": { } } }
```
`details` is present only for errors that have safe, structured extra information (e.g. `VALIDATION_ERROR`'s field-level issues). Fixed codes for Phase 1 (`api/src/lib/errors.ts`): `VALIDATION_ERROR` (400), `UNAUTHENTICATED` (401), `FORBIDDEN` (403), `NOT_FOUND` (404), `CONFLICT` (409), `RATE_LIMITED` (429), `INTERNAL_ERROR` (500).

**Non-disclosing authorization failure vs. FORBIDDEN (§4, §6, refined in Layer 4B):** a `profile_id` that does not exist and a `profile_id` the caller has *no access scope to at all* return the identical `404 NOT_FOUND` response — never a `403` (which would confirm the profile's existence to an Account with no relationship to it) and never a silent fallback. Once a caller has *some* access scope to a profile (e.g. `view_only`), that profile's existence is no longer secret from them, so an operation their scope doesn't cover (e.g. a `view_only` caller attempting a write) returns `403 FORBIDDEN` instead — this is more informative and correct than another 404 once existence is already known to the caller. Every Layer 4B route applies this via one shared helper (`api/src/lib/authorize.ts`), so the 404-vs-403 boundary is decided in exactly one place, not per route.

**Pagination (§8):** cursor-based, fixed as the one convention for every future list endpoint. Query parameters `cursor` (opaque, caller must not decode/construct it) and `limit` (default 20, max 100). Response wrapper: `{ "data": [...], "pagination": { "nextCursor": string | null, "limit": number } }` (the "typed wrapper" §6 anticipates).

**Idempotency (§7):** an `Idempotency-Key` request header, scoped per `(Account, route, key)`. Reusing a key with a different request body is a `409 CONFLICT`. This is transport-level retry-safety (never double-apply one HTTP write), distinct from `ImportJob`'s own domain-level idempotency keyed on `idempotency_key`/`canonical_url`/`content_fingerprint` (§7 above) — a future import endpoint may use both for different reasons. No endpoint requires this header yet; import endpoints are the first expected consumer and are not implemented in Layer 4A.

**Authentication (§4):** Supabase Auth access tokens are verified locally by API middleware (Layer 12A.1: against the project's JWKS for ES256/RS256 JWT signing keys, or, only when configured, the legacy HS256 secret — `37_Authentication_and_Login.md` §16), deriving the caller's Account only from the token's verified `sub` claim — never from any client-supplied value. Every rejected token is the same generic `401 UNAUTHENTICATED`; if the signing keys cannot be fetched the API answers `503 SERVICE_UNAVAILABLE` instead, so a client never ends the user's session over a server-side outage. This is one layer of the defense-in-depth chain fixed by Layer 4A: **Supabase authentication → API Account/Profile authorization → PostgreSQL RLS**. The API's authorization check is never treated as a substitute for RLS: every database read/write for a profile-scoped request still runs with the caller's own forwarded token (via Supabase's PostgREST/RPC endpoints, `@supabase/supabase-js`), never a service-role credential, so RLS is enforced independently of, and in addition to, the API-layer check.

**Guardian scope context (§4, `33_Security_and_Privacy.md` §2):** authorization resolves to one of `full_management` / `view_only` / `pediatric_weight_management` (the same value `profile_access_scope()` returns — the API never re-derives this independently of the database function that RLS itself uses), not a flattened boolean. Feature endpoints added later read this scope to decide permitted operations.

**Safe projections (§10, `33_Security_and_Privacy.md` §9.3/§9.4):** a `pediatric_weight_management` caller's Profile response omits `account_id`, `created_at`, and `deleted_at`, returning only `id`, `display_name`, `is_child`, `date_of_birth`, `access_scope`. Direct-owner/`full_management`/`view_only` callers receive the standard projection (adds `account_id`, `created_at`). No endpoint returns a raw database row.

**Implemented endpoints (feature APIs remain out of scope — see §11):**
- `GET /health` — unauthenticated liveness check.
- `GET /v1/profiles` — every Profile visible to the authenticated Account (owned, plus child profiles via an active `GuardianAuthorization`), paginated per the convention above.
- `GET /v1/profiles/{profile_id}` — a single Profile, safely projected per its resolved access scope.

---

## 13. Layer 4B — Profile Mutation, Goal, Target, and Measurement APIs (implemented)

Builds on §12's foundation. Every endpoint below uses the same authentication → API authorization → RLS chain, the same error envelope, and the same cursor pagination convention; nothing here introduces a second mechanism for any of those. Authorization matrices (which `full_management` / `view_only` / `pediatric_weight_management` may do what) are **not redecided here** — every allowed-scope list is transcribed verbatim from the already-approved RLS policies (`supabase/migrations/20260825121300_rls_targets_and_goals.sql`, `20260825121900_rls_pediatric_weight_management.sql`) and `33_Security_and_Privacy.md` §9's access matrix; the API never broadens what RLS already decided.

**`PATCH /v1/profiles/{profile_id}`** — `full_management` only. Body: `{ display_name?, date_of_birth? }`. `account_id`, `is_child`, `created_at`, and `deleted_at` cannot be set through this endpoint — the schema is strict, so a body carrying them (or any other unknown field) is a `400 VALIDATION_ERROR` and nothing is written (PR #14 security review L5, 2026-12-26; before that they were silently stripped), and `20260825130000_profile_immutable_columns.sql` freezes them at the database layer too (defense in depth), closing the same class of column-mutability gap already closed twice in Layer 3 (`auth_identity`, `guardian_authorization`).

**Goal** (`full_management`/`view_only`/`pediatric_weight_management` read; `full_management`/`pediatric_weight_management` write — `view_only` is read-only):
- `GET /v1/profiles/{profile_id}/goals`, `GET .../goals/{goal_id}`
- `POST /v1/profiles/{profile_id}/goals` — `goal_type` fixed enum (`weight_loss | maintenance | weight_gain | micronutrient_improvement | fiber_improvement | other`), `target_weight_kg?`, `target_date?` (future date), `notes?`, `is_active?`.
- `PATCH .../goals/{goal_id}` — partial update of the same fields, including `is_active` as the deactivation path.
- No `DELETE`: RLS still permits `full_management` to hard-delete (unchanged, Layer 2), but the API deliberately does not expose it — `is_active` is the intended way to retire a Goal while preserving history.
- **Known specification gap, not resolved by this layer:** `29_Data_Model_Data_Dictionary.md` §7 notes `goal_type` is "restricted to safe subset per Master §10.3" for pediatric profiles, but Master §10.3 states only qualitative product principles ("avoid adult-style aggressive weight-loss logic"), not a concrete list of which `goal_type` values are safe for a child. Layer 4B does not invent that list — doing so would be inventing a child-safety rule outside any approved specification. All six enum values remain selectable for a child profile via `pediatric_weight_management`/`full_management`, exactly as RLS already permits. This should be resolved by an approved specification before pediatric goal-setting is exposed in a mobile client.

**NutritionTarget** (field-level rows, not a wide object; read: all three scopes; write/"replace": `full_management`/`pediatric_weight_management`; `view_only` cannot write; no scope can `UPDATE` — see below):
- `GET /v1/profiles/{profile_id}/nutrition-targets` — current active value per field only.
- `GET .../nutrition-targets/history?field_name=` — full history (active + superseded), optionally filtered to one field.
- `POST /v1/profiles/{profile_id}/nutrition-targets` — `{ field_name, value, unit }`. "Replacing" a field is always a new row; the existing `trg_nutrition_target_supersede` trigger deactivates the prior active row for that `(profile_id, field_name)` atomically, together with `uq_nutrition_target_active_field`, so a duplicate-active state can never exist even transiently. No `PATCH`/`PUT` exists for an individual row — this is enforced by the RLS layer having no `UPDATE` grant at all, not merely by the API omitting a route.
- `field_name` has no fixed vocabulary in Phase 1 (Data Dictionary §8) — validated as a safe lowercase snake_case identifier shape, not against a closed enum. Per-field canonical units and plausible ranges are Phase 2 vocabulary concerns; only generic validation (finite, positive, bounded) is applied now. **Superseded by Layer 7C (§20):** `field_name` must now be a canonical target key or accepted alias, stored canonically in its reporting unit.

**ClinicianTarget** (read: all three scopes; write: `full_management` ONLY — `pediatric_weight_management` cannot create a row here, matching RLS's deliberate omission of an insert policy for this scope):
- `GET /v1/profiles/{profile_id}/clinician-targets`, `GET .../clinician-targets/history?field_name=`.
- `POST /v1/profiles/{profile_id}/clinician-targets` — `{ field_name, value, unit }` only. `verification_status`, `source_type`, `provided_by_account_id`, and `entered_at` are never read from the request body — all four are computed server-side (`verification_status` is always `unverified`; `source_type` is derived from whether the target profile is a child; `provided_by_account_id` is the caller; `entered_at` is the server clock). **Creating a `platform_verified` row is not implemented** — it requires a separate, not-yet-approved verified-clinician-integration workflow; this is reported as deferred, not invented.

**WeightMeasurement** (immutable historical data; read: all three scopes; write: `full_management`/`pediatric_weight_management` — `view_only` cannot record a measurement):
- `GET /v1/profiles/{profile_id}/weight-measurements`
- `POST /v1/profiles/{profile_id}/weight-measurements` — `{ measured_at, value_kg, corrects_measurement_id? }`. `source` is always forced to `user_entered` server-side (never read from the request) — a client can never claim `wearable_synced` or `clinician_entered` through this endpoint (Data Dictionary §10: `source` is system_computed). A correction is a new row referencing the measurement it corrects via `corrects_measurement_id` (validated to belong to the same profile); there is no `PATCH`/`DELETE` — the Layer 1 `prevent_update()` trigger blocks `UPDATE` unconditionally regardless of RLS or API code.

**`GET /v1/profiles/{profile_id}/effective-target`** — the `EffectiveTargetResolver` (29_Data_Model.md §4.1), computed fresh on every request, never persisted by default. Response: `{ profile_id, resolved: { <field_name>: { value, unit, source, source_reference } }, resolver_version, resolved_at, implemented_sources }`. `resolved` is keyed by field name (matching this document's own worked example under the original §8). **Phase 1 implements only 2 of Master §8.1's 4 precedence levels** — `clinician_target` (wins) and `user_target` (fallback); `safety_rule` and `profile_derived` require formulas that belong to the not-yet-built Nutrition Engine and are never fabricated. `implemented_sources` (`["clinician_target", "user_target"]`) makes this contractually explicit. A field with no active source under either implemented level is simply absent from `resolved` — there is no Phase 1 vocabulary of "all possible fields" to report it as an explicit gap against.

**`GET /v1/profiles/{profile_id}/effective-target-snapshots`** — list only, same three read scopes. **No `POST` endpoint**: `EffectiveTargetSnapshot` creation is kept internal (spec-required — every `snapshot_reason` value is tied to a feature, meal logging/daily summaries/AI coach/data export, that does not exist yet). The write path exists as an internal service method (`EffectiveTargetService.createSnapshotInternal`, `full_management` only, matching RLS) for a future layer that implements one of those features to call, and is exercised directly by tests to prove immutability now.

---

## 14. Phase 2 Layer 5A — Food & Conversion Foundation (implemented)

Builds on §12/§13: same authentication → API authorization → RLS chain, error envelope and cursor pagination. Food, FoodAlias, FoodServing, Nutrient and FoodNutrient are **global reference data**, not profile data (Master §13), so these routes take no `profile_id` and need no profile scope — but every route still requires an authenticated Account token, and every query runs with the caller's own token under the `authenticated` role's RLS (`20260825121200_rls_food_reference_data.sql`: SELECT only). **No endpoint writes food reference data**; population belongs to a trusted ingestion workflow that is not part of this layer. Schema additions: `20260927120000_food_conversion_foundation.sql`; search revised by `20260928120000_food_search_canonical_name.sql` (final alignment).

**Endpoints:**
- `GET /v1/foods?q=&locale=&cursor=&limit=` — food search (localized aliases first, `canonical_name` as fallback). `q` (1–100 chars after normalization) is NFKC-normalized, trimmed, whitespace-collapsed and lower-cased; `%`/`_` are literal characters. `locale` (BCP 47 `language[-Script][-REGION]`, default `en`) is canonicalized (`ar-ae` → `ar-AE`). Result items: `{ id, canonical_name, category, source, display_name | null, display_locale | null, match: { source: alias|canonical_name, text, locale | null, kind: exact|prefix|contains, alias_source | null, identity_confirmation_required } }`. No match is an empty page, not an error.
- `GET /v1/foods/{food_id}?locale=&region=` — `{ id, canonical_name, category, source, display_name | null, display_locale | null, locale, region, density: { g_per_ml, source } | null, aliases[], servings[], nutrients[] }`. `nutrients[]` returns **every** sourced value (`{ nutrient_id, nutrient_key, nutrient_unit, amount, basis_quantity, basis_unit, source }`); choosing among coexisting sources is a calculation concern (Layer 5B), not decided here.
- `POST /v1/foods/{food_id}/convert` — body `{ quantity, from: { unit } | { serving_id }, to: { unit } | { serving_id } }` (exactly one key per side). Computes; persists nothing; safe to retry.
- `GET /v1/nutrients?cursor=&limit=` — the nutrient vocabulary, ordered by `canonical_key`.
- `GET /v1/units` — the unit registry with exact factors. `POST /v1/units/convert` — body `{ quantity, from_unit, to_unit }`, food-independent.

**Locale behavior.** Lookup chain = BCP 47 truncation then the default `en` (`zh-Hant-TW` → `zh-Hant` → `zh` → `en`). Search matches aliases in **every** locale (a food is never hidden because its only alias is in another language). `canonical_name` is also searchable as a deterministic fallback, matched as stored and with `_` read as a space (`chickpeas cooked` finds `chickpeas_cooked`). Ranking: match tier (**any alias match before any canonical_name-only match**, both per food and across foods) → match kind (exact, prefix, contains) → alias locale (position in the chain, then same language/other region, then other) → validated before `ai_matched` → primary → shorter matched text → `canonical_name` → id. `display_name` is the food's best alias for the chain, independent of what matched; it is `null` when the food has no alias — `canonical_name` is an internal key and is never returned as a translated display label, even when it was the matched text. Ranking is implemented once, in `search_foods()` (SECURITY INVOKER, `authenticated` only).

**Region behavior.** `region` defaults to the locale's region subtag. Food detail lists servings for that region plus region-agnostic ones (region-specific first) and omits other regions' servings; any serving remains convertible by explicit `serving_id`.

**Conversion rules (deterministic, Master §5).** Two dimensions, one canonical base each: mass → `g`, volume → `ml`. Path: source → base (unit factor, or `serving.canonical_quantity`) → mass/volume crossing **only** via the food's stored `density_g_per_ml` → target (÷ unit factor or ÷ serving quantity). All factors are exact legal definitions (e.g. `lb` = 453.59237 g, `cup_us` = 236.5882365 ml, `cup_us_legal` = 240 ml); arithmetic is exact rational (BigInt), so there is no floating-point drift. Regionally ambiguous measures (`cup`, `tbsp`, `tsp`, `fl_oz`, `pint`, `quart`, `gallon`) are **not** defaulted to any system. Count measures (slice, piece) are FoodServings, not units.

**Precision.** Rounded once, at the end: 6 decimal places in the target unit, ROUND_HALF_UP; response carries `precision: { decimal_places: 6, rounding: "half_up" }`. A non-zero result that would round to 0 is returned as unresolved (`result_rounds_to_zero`), never as `0`. Display rounding (e.g. whole grams) is a presentation concern and is not applied here.

**Outcomes.** `200 { status: "converted", quantity, unit, serving_id, precision, steps[], provenance[], confirmation_required, conversion_version }` or `200 { status: "unresolved", reason, message, candidates?, conversion_version }` with `reason` ∈ `unknown_unit`, `ambiguous_unit` (with `candidates`), `incompatible_dimensions` (unit-only mass↔volume), `density_unavailable`, `serving_not_found` (including another food's serving), `invalid_reference_data`, `result_rounds_to_zero`. An unresolved conversion is a defined outcome (§6), not an HTTP error. Malformed requests are `400 VALIDATION_ERROR`; an unknown `food_id` is `404 NOT_FOUND`.

**Provenance.** `steps[]` lists every factor applied (exact decimal string, multiply/divide, reference id); `provenance[]` names each unit definition, FoodServing and density used with its `source`. `confirmation_required` is `true` and `authoritative` is `false` whenever any reference value used is `ai_matched` (Master §16 — an unvalidated match does not silently become authoritative). `conversion_version` (`conversion-5a.1`) identifies the rule set.

**Final architecture decisions (Layer 5A alignment — normative).** These supersede anything above that is less specific.
1. *Nutrient basis.* `FoodNutrient.basis_quantity`/`basis_unit` are approved. Every nutrition calculation must read each record's explicit basis; no code may assume a record is per 100 g.
2. *Density.* `food.density_g_per_ml`/`density_source` are approved. Mass ↔ volume conversion happens only when trusted food-specific density exists. 1 ml = 1 g is never assumed, globally or per food.
3. *Serving canonical unit.* FoodServing canonical quantities normalize to `g` or `ml`, so a named serving resolves to an authoritative mass **or** volume. This does not make every serving convertible between mass and volume; that still requires density (rule 2).
4. *Ambiguous household units.* Generic `cup`, `tbsp`, `tsp`, `fl_oz`, `pint`, `quart`, `gallon` never silently select a measurement system: they are unresolved (`ambiguous_unit` + `candidates`) unless an explicit system-specific unit (e.g. `cup_us`, `tbsp_metric`) or a region-specific FoodServing resolves the meaning. Explicit variants remain in the registry.
5. *Precision.* Exact internal arithmetic with one final rounding boundary; 6 decimal places is the conversion-API precision, **not** the mobile display precision. Nutrition calculation must not round intermediate results.
6. *Conversion endpoint.* `POST` is correct for deterministic conversion: it takes structured input even though it persists nothing.
7. *Locale search.* Localized aliases are the primary search surface; `canonical_name` is a searchable fallback that ranks below alias matches and is never exposed as a display label (see "Locale behavior").
8. *AI identity vs nutrition authority.* **Food identity matching** and **nutrition data authority** are separate. An `ai_matched` alias (or any AI-assisted Food match) may identify a canonical Food and is flagged `identity_confirmation_required`; it does **not** make any AI-generated calories, macronutrients, micronutrients, serving weights or density authoritative, and it never creates FoodNutrient/FoodServing/density data. Layer 5B may perform authoritative nutrition calculations only from approved reference values with acceptable provenance. If a Food is identified but trusted nutrient data for it is unavailable, the engine must report that limitation — never substitute an AI-generated estimate as trusted FoodNutrient data. Conversions using `ai_matched` serving weights or density return `authoritative: false`.
9. *FoodNutrient source selection.* Multiple sourced values are returned side by side and no source is chosen. Layer 5B must define a deterministic nutrient-source resolution policy **before** nutrition aggregation is implemented. The source classes (`trusted_database`, `manufacturer_label`, `user_entered`, `ai_matched`) must remain distinguishable.
10. *Serving localization.* **Deferred.** FoodServing has no `locale` column and is not being redesigned now; serving descriptions are returned as stored. Localizing serving descriptions is a recorded requirement for later localization work.
11. *Pagination.* The 1000-row in-memory search/list pagination is acceptable for the development foundation only. Before a production-scale food database is loaded, food search/list must move to database-pushed pagination and search (with appropriate indexing).
12. *Production food data.* No production nutrition database has been selected. No production food data is loaded; test fixtures are test-only. Source selection, licensing and ingestion are separate work.

**Known limitations.** No production food data is loaded — integration tests use clearly labeled fixtures (`api/tests/helpers/foodFixtures.ts`); an approved external source and ingestion workflow are still required. Substring search is a sequential scan over `food_alias` (no trigram index yet). `FoodServing` has no `locale` column, so serving descriptions are returned as stored. Localized nutrient display labels (`(nutrient_id, locale)` lookup) are not implemented. Nutrient scaling/aggregation and source resolution are Layer 5B (rule 9). Search does a full scan over `food_alias` and `food` (rule 11).

---

## 15. Phase 2 Layer 5B — Deterministic Nutrition Calculation Engine (implemented)

The **single authoritative nutrition calculator** (Master §5). Food logging, recipe nutrition, the daily tracker, meal planning, grocery/portion intelligence, analytics and the AI coach must call this engine (`api/src/domain/nutrition/nutrition.engine.ts`) and must not implement their own nutrition arithmetic. AI never calculates calories, macronutrients, fiber, micronutrients, serving scaling, unit conversion or aggregation; once a Food and quantity are resolved, values come only from here. No schema change was needed.

**Endpoint.** `POST /v1/nutrition/calculate` — authenticated; reads reference data under the caller's own RLS-scoped token; **persists nothing** (no MealLog, Recipe or snapshot) and cannot modify Food/Nutrient data; safe to retry.

Request: `{ items: [{ food_id, quantity, unit } | { food_id, quantity, serving_id }] }`, 1–50 items. `quantity` is a finite number `> 0` and `≤ 1,000,000`. `unit` must be an exact Layer 5A registry code (`g`, `kg`, `ml`, `cup_us`, …); unit synonyms (`grams`), natural-language amounts (`handful`) and regionally ambiguous measures (`cup`) are rejected — interpreting them belongs to a later input/AI layer.

Response (200):
```
{ calculation_version: "nutrition-calculation-5b.1", conversion_version: "conversion-5a.1",
  precision: { decimal_places: 6, rounding: "half_up" },
  items: [{ index, food_id, canonical_name, input: { quantity, unit, serving_id },
            normalized_quantity: { status: "converted", quantity, unit: g|ml, authoritative, steps[], provenance[] }
                               | { status: "unresolved", reason, message },
            resolved_nutrient_count,
            nutrients: [{ nutrient_id, nutrient_key, unit, status, value | null, is_zero, below_output_precision,
                          source: { food_nutrient_id, source, amount_per_basis, basis_quantity, basis_unit, quantity_in_basis_unit } | null,
                          candidates[], excluded[], conversion_reason | null }] }],
  aggregate: { item_count, coverage_summary: { complete, partial, unavailable },
               nutrients: [{ nutrient_id, nutrient_key, unit, coverage, value | null, is_zero, below_output_precision,
                             resolved_item_count, item_count, missing: [{ index, status }] }] } }
```
Every nutrient in the `Nutrient` vocabulary appears, per item and in the aggregate, so "unknown" is always explicit.

**Invalid input vs unresolved reference data.** Invalid input is `400 VALIDATION_ERROR` with the offending path (`items.N.food_id`, `items.N.serving_id`, …): malformed/zero/negative/non-finite/oversized quantity, unsupported unit, both or neither of `unit`/`serving_id`, unknown `food_id`, a `serving_id` that does not exist or belongs to another food. Legitimately insufficient reference data is **not** an error: it is a per-nutrient status in a 200 response.

**Pipeline** (per item): input → normalize the quantity to its own canonical base (`g`/`ml`) with the Layer 5A engine → for each nutrient, resolve the one authoritative FoodNutrient record → read **its** explicit `basis_quantity`/`basis_unit` (never assume per 100 g) → convert the input into `basis_unit` with the Layer 5A engine (mass ↔ volume only via stored trusted density) → `value = amount × quantity_in_basis_unit ÷ basis_quantity` → aggregate across items → round once at the output. The engine reuses Layer 5A's `convertExact` (the unrounded form of `convert`), so no conversion logic is duplicated and no converted quantity is rounded before scaling. Servings carry no nutrition of their own: `2 × (1 slice = 30 g)` → 60 g → scaled from the nutrient basis.

**Nutrient statuses.** `resolved` (value present; may be exactly 0), `no_data` (no FoodNutrient record), `not_authoritative` (only `ai_matched`/`user_entered` records), `ambiguous_nutrient_source`, `basis_unreconcilable` (e.g. volume input vs per-100 g basis without density; `conversion_reason` says why), `non_authoritative_quantity` (the only path to the basis uses an `ai_matched` serving weight or density), `quantity_unresolved`, and (Layer 6A, recipe aggregates only) `item_unresolved` — the item never reached the engine, e.g. an unmatched recipe ingredient (§17). Layer 7A meal aggregates may also list `partial_contribution` in `missing[]` (§18). Only `resolved` carries a value; every other status has `value: null`, never 0.

**Source-resolution policy** (one Food + one Nutrient → at most one record; `sourceResolution.ts`):
1. Only `trusted_database` and `manufacturer_label` values can be authoritative.
2. `ai_matched` values are never authoritative (§14 rule 8) — excluded and listed in `excluded[]` with `ai_matched_not_authoritative`.
3. `user_entered` values are excluded (`user_entered_not_permitted`) because Master §16 allows user-entered label data only within a product/user-data workflow that permits it, and none exists yet. They stay identifiable. (Since the Layer 5C final boundary, global `food_nutrient` rejects new `user_entered`/`ai_matched` rows; rules 2–3 remain as defense in depth for any retained historical row and for future non-global inputs.)
4. Exactly one authoritative candidate → selected, with its `food_nutrient_id`, source and basis in `source`.
5. Both `trusted_database` **and** `manufacturer_label` → `ambiguous_nutrient_source` with both `candidates`, even if the amounts agree. The principle "label data for the exact product, database data for a generic food" needs to know whether a Food row is a generic food or an exact branded product; the current schema cannot tell (`Food` is "food/product identity", `Product`/`Barcode` are not modeled, and `Food.source` is the identity row's provenance, not its kind). Resolving this needs the Product model (`11_Barcode_and_QR.md`). **Resolved by Layer 11A (§27):** label nutrition now belongs to Product; new `food_nutrient` rows are `trusted_database` only, so this rule applies only to legacy Food rows.
Competing values are **never summed and never averaged**.

**AI identity vs nutrition authority.** A Food identified through an `ai_matched` alias is calculated like any other Food, but only from authoritative records. If none exist, every nutrient is `no_data`/`not_authoritative` with a null value — the engine reports the limitation and never estimates.

**Energy.** Energy is an ordinary nutrient: the stored authoritative energy value is scaled like any other. There is **no** energy derivation (no 4/4/9 or other factor formula); if no authoritative energy value is stored, energy is unavailable. Energy in different units (`kcal` vs `kJ`) is not interconverted (see unit normalization).

**Macros, fiber, micronutrients.** One arithmetic path for every nutrient; no per-nutrient special cases. Fiber is a normal nutrient; Fiber Intelligence must consume these values. The engine is keyed by `Nutrient.canonical_key` and does not hard-code which keys are "calories"/"protein"/"carbohydrate"/"fat" — no approved nutrient vocabulary exists yet (see limitations).

**Nutrient-unit normalization** (`nutrientUnits.ts`). Values are reported in the Nutrient's canonical unit (`Nutrient.unit`). Aggregation normalizes every contribution to that unit before adding. Compatible: `g`, `mg`, `mcg` (`µg`/`μg`/`ug` are spellings of `mcg`), exact SI factors. **Not** converted: `kcal` ↔ `kJ` (several factors are in use and none is approved), `IU` or any other unit ↔ anything but itself. A contribution in an incompatible unit is left out and reported in `missing[]` as `incompatible_unit`, never added. Because `FoodNutrient` stores amounts in `Nutrient.unit`, all stored values of one nutrient already share a unit today; the normalization guards the aggregation boundary.

**Completeness.** Per aggregate nutrient: `complete` = a resolved value for every item; `partial` = for some items (the `value` is the sum of the known contributions — a **lower bound, not a total**; `missing[]` lists each excluded item and why); `unavailable` = no item resolved, `value: null`. Clients must not display a partial value as a complete total.

**Known zero vs unknown.** A stored FoodNutrient amount of 0 is a known zero (`status: resolved`, `value: 0`, `is_zero: true`); the absence of a record is unknown (`no_data`, `value: null`). Known zeros aggregate as known values (all-zero ⇒ `complete`, `0`, `is_zero: true`). `below_output_precision: true` marks a non-zero value that rounds to 0, so it is never mistaken for a known zero.

**Precision.** All arithmetic is exact rational (BigInt) — quantities, conversion factors, densities, bases and sums — so there is no floating-point accumulation and no intermediate rounding (three items of exactly ⅓ g aggregate to exactly 1 g). Rounding happens once, at the API output: 6 decimal places, ROUND_HALF_UP. Per-item values and the aggregate are each rounded from their own exact values, so rounded per-item values may not sum to the rounded aggregate in the last decimal place; the aggregate is the authoritative total. 6 dp is the API precision, not the mobile display precision.

**Calculation version.** `nutrition-calculation-5b.1` (and the underlying `conversion-5a.1`) is on every response so a future persisted Recipe/Meal nutrition snapshot can record which deterministic rules produced it. Any change to these rules must bump the version.

**Provenance.** Per item: the Food, the input and its normalized quantity with every conversion step and the serving/density sources used; per nutrient: the selected `food_nutrient_id`, its source, `amount_per_basis`, basis and `quantity_in_basis_unit`, the excluded records and why, or the ambiguous candidates. The domain layer keeps the exact rational values; only rounded numbers leave the API.

**Security.** Authentication is required; reads use the caller's token under RLS (SELECT-only on the food tables); no service-role access; only `POST /v1/nutrition/calculate` exists on this route.

**Known limitations / deferred.**
- ~~No approved nutrient vocabulary~~ — **resolved by Layer 5C (§16)**. The engine stays key-agnostic.
- ~~`trusted_database` vs `manufacturer_label` conflicts stay ambiguous until the Product model can tell generic foods from exact products~~ — **resolved by Layer 11A (§27)**: authority is identity-scoped; only legacy Food rows can still be ambiguous.
- `user_entered` nutrient values are unusable until a product/user-data workflow permits them.
- ~~User-entered serving weights remain usable~~ — **superseded by Layer 5C (§16)**: user-entered servings/densities are personal data, rejected from the global tables and non-authoritative if encountered.
- Reference data is fetched per request (nutrient vocabulary capped at 1000 rows), per the §14 rule-11 development-foundation limits.

---

## 16. Phase 2 Layer 5C — Nutrient Vocabulary & Data Authority (implemented)

Architecture hardening on top of §15. **The nutrition engine is unchanged in its arithmetic and stays nutrient-key agnostic**: it never branches on protein, fiber, iron or any other key. The vocabulary is metadata for projections, analytics and ingestion. Layer 5B's `ambiguous_nutrient_source` behavior is approved as-is (competing usable records for one Food + Nutrient are never averaged, summed or arbitrarily ordered; the future Product/Barcode model supplies the missing context). Migration: `20260929120000_nutrient_vocabulary_and_authority.sql`. Code: `api/src/domain/nutrition/vocabulary.ts`, `nutritionSummary.ts`, `api/src/domain/authority/authority.ts`.

**Canonical nutrient vocabulary.** Stable, language-independent `Nutrient.canonical_key` values (translated labels belong to the `(nutrient_id, locale)` lookup, never new keys). Seeded by the migration as platform metadata (not food data); a test asserts the database rows equal the code registry.

| key | role | unit | canonical meaning (what a source value must mean to map here) |
|---|---|---|---|
| `energy` | energy | kcal | Food energy in kcal as stated by the source; never derived |
| `protein` | macronutrient | g | Total protein |
| `carbohydrate` | macronutrient | g | **Total carbohydrate, including dietary fiber and sugars** (US "Total Carbohydrate", USDA "by difference") * |
| `fat` | macronutrient | g | Total fat (total lipid) |
| `fiber` | fiber | g | Total dietary fiber |
| `sodium` | micronutrient | mg | Sodium (not salt) |
| `potassium`, `calcium`, `iron`, `magnesium`, `zinc` | micronutrient | mg | The element as stated |
| `vitamin_a` | micronutrient | mcg | mcg RAE * |
| `vitamin_c` | micronutrient | mg | Ascorbic acid |
| `vitamin_d` | micronutrient | mcg | D2 + D3 by mass; IU not mapped * |
| `vitamin_e` | micronutrient | mg | Alpha-tocopherol * |
| `vitamin_k` | micronutrient | mcg | By mass as stated |
| `thiamin`, `riboflavin`, `vitamin_b6` | micronutrient | mg | As stated |
| `niacin` | micronutrient | mg | As stated; preformed vs niacin equivalents recorded per source mapping * |
| `folate` | micronutrient | mcg | mcg DFE; food/total folate not mapped without an approved conversion * |
| `vitamin_b12` | micronutrient | mcg | As stated |

\* `measure_requires_mapping_review`: several distinct scientific measures share the name, so each source's measure must be confirmed when its ingestion mapping is written, never assumed.

**Roles.** `Nutrient.role` ∈ `energy | macronutrient | fiber | micronutrient | other` — explicit metadata, never inferred from display strings. `GET /v1/nutrients` returns `role` and accepts `?role=` to filter. Every nutrient in `POST /v1/nutrition/calculate` (per item and aggregate) and in `GET /v1/foods/{id}` carries `nutrient_role`.

**Reporting units.** One per nutrient (`Nutrient.unit`), enforced by `nutrient_role_reporting_unit`: energy → `kcal`; macronutrient and fiber → `g`; micronutrient → `mg` or `mcg`. `IU` and `kJ` are not permitted reporting units. There is exactly one energy identity (`uq_nutrient_single_energy`). IU ↔ mass conversions are not implemented; an IU-only source value stays unmapped.

**Energy semantics.** `energy` in kcal is the one canonical energy identity for application summaries. Stored authoritative energy values are the only source; missing energy is never derived from macronutrients (no 4/4/9). kJ may be accepted as source data only once an explicit kJ → kcal policy is approved; until then a kJ-only value is not mapped, and kcal and kJ are never combined (the engine refuses to add incompatible units).

**Carbohydrate semantics.** The platform `carbohydrate` is total carbohydrate including fiber. Datasets that distinguish "by difference", "available" and "total" must be mapped explicitly by ingestion; "available carbohydrate" (fiber excluded) must not be mapped to `carbohydrate` without an approved conversion. No fuzzy name matching. The platform does not compute net carbohydrate.

**Data authority model** (`authority.ts`; every provenance/source entry now carries `authority`):

| class | source | meaning |
|---|---|---|
| `global_reference` | `trusted_database` | approved trusted database value; authoritative for everyone |
| `exact_product` | `manufacturer_label` | authoritative for the exact represented product; competes ⇒ ambiguous until Product identity exists |
| `personal_user_confirmed` | `user_entered` | user-confirmed personal data; usable only for that user's own resolved food/meal within an approved personal/product workflow; never global reference, never authoritative for other users |
| `non_authoritative_inference` | `ai_matched` | AI match/estimate; may suggest, never authoritative |

**User-entered servings and density.** `food_serving` and `food` are global tables with no owner column, so a user-entered serving weight or density stored there would be read by — and reused for — every account. The database now rejects both (`food_serving_no_personal_source`, `food_density_no_personal_source`), and the engine treats any user-entered serving/density it encounters as non-authoritative (`authority: personal_user_confirmed`, conversion `authoritative: false`, nutrients `non_authoritative_quantity`). User-confirmed amounts reach the engine today as explicit quantities (e.g. "my bowl = 250 g" is sent as `250 g`). **Future need:** a profile-scoped serving/measurement mechanism (owned by a later Food Logging/personalization layer) to store "my bowl = 250 g" as personal data. It must never be auto-promoted into `food_serving`.

**AI-matched servings/density.** Remain non-authoritative (`non_authoritative_inference`). AI may suggest "about one cup" or "about 120 g"; a later user confirmation turns that into a user-confirmed input quantity for that user's meal — it never becomes global reference data.

**Nutrition summary projection.** `POST /v1/nutrition/calculate` now also returns `summary` (aggregate) and `items[].summary`:
```
summary: { energy_kcal, protein_g, carbohydrate_g, fat_g, fiber_g }
  each: { nutrient_key, value | null, is_zero, below_output_precision,
          coverage: complete|partial|unavailable,
          status: null | partial | no_data | <item nutrient status> | not_in_vocabulary | unit_mismatch,
          resolved_item_count, item_count }
```
A **projection** of the Layer 5B result (`nutritionSummary.ts`): it looks up each field's canonical key and copies the already-calculated value and coverage. It performs no arithmetic — no summing, scaling, derivation or unit conversion. Unavailable stays `null`, partial stays `partial` (a lower bound), a known zero stays `0` with `is_zero: true`. A field is bound to its key **and** unit (`energy_kcal` requires `energy` in kcal); otherwise it is `unavailable` with `unit_mismatch`/`not_in_vocabulary` rather than mislabeled. Stable shape for recipe cards, meal logs, the daily tracker, meal plans and progress screens.

**Micronutrients** stay in the generic `nutrients[]` result (same engine), found by stable key (`iron`, `calcium`, `vitamin_d`, …) or `nutrient_role: "micronutrient"`. No separate micronutrient engine.

**Production ingestion contract** (normative for any future dataset; nothing is ingested yet):
1. Every external nutrient identifier is mapped explicitly to a platform `canonical_key` (e.g. `<source> nutrient 1008 → energy`, `<source> nutrient 1003 → protein`). Display-name matching alone is never a mapping.
2. Each mapping records the source's measure/definition and unit and must match the canonical meaning above; a mismatch (kJ energy, IU vitamins, available carbohydrate, food folate, retinol) is left unmapped until an approved conversion exists. Mapping-review nutrients (*) need explicit sign-off.
3. Amounts are stored in the nutrient's reporting unit (converted only within g/mg/mcg); `basis_quantity`/`basis_unit` state the source's basis explicitly.
4. A nutrient the source does not report gets **no** row (unknown); a reported 0 gets a 0 row (known zero).
5. Mappings are versioned and provenanced (source dataset + release, mapping version, reviewer), so every FoodNutrient value can be traced to its source identifier.
6. Ingested rows use `trusted_database` or `manufacturer_label` only; the global tables never receive `user_entered` servings/density or `user_entered`/`ai_matched` nutrient values.

**Global nutrient data boundary (Layer 5C final).** `food_nutrient` is **global/reference nutrition data**. Migration `20260930120000_food_nutrient_global_source_boundary.sql` adds `food_nutrient_global_source`: new or updated rows must be `trusted_database` (trusted ingestion/admin workflows) or `manufacturer_label` (representable; exact-product resolution deferred to Product/Barcode). **Personal user-entered nutrition is not stored in `food_nutrient`** — it will belong to an approved profile/product-specific workflow and storage model (not designed yet). **AI estimates are not stored in `food_nutrient` as global nutrition truth.** The constraint is added `NOT VALID` so historical rows are never silently deleted: any pre-existing `user_entered`/`ai_matched` row is reported by the migration (`NOTICE`), kept for explicit review, still excluded by the engine, and cannot be updated in place; `alter table food_nutrient validate constraint food_nutrient_global_source` once reviewed. Authenticated clients have no write access to the table in any case (RLS, SELECT-only). The engine's exclusion of `ai_matched`/`user_entered` records is tested with in-memory records (unit tests); the integration fixtures contain only permitted sources.

---

## 17. Phase 2 Layer 6A — Recipe Book Core & Deterministic Recipe Nutrition (implemented)

Builds on §12–§16: same authentication → API authorization → RLS chain, error envelope and cursor pagination. Uses the existing Layer 1 entities `Recipe`, `RecipeVersion`, `RecipeIngredient`, `RecipeInstruction`, `RecipePersonalizedVariant` — no second recipe system. `09_Recipe_Intelligence.md` and `10_Recipe_Library.md` are **not available in the repository**; only the deterministic core below is implemented, and everything those documents own (discovery, sharing, deletion semantics, categories/tags/ratings, favorites, import, AI) is deferred rather than invented. Migration: `20261001120000_recipe_book_core.sql`. Code: `api/src/domain/recipes/`.

**Endpoints** (all under `/v1/profiles/{profile_id}`):

| Method & path | Scopes | Purpose |
|---|---|---|
| `GET /recipes?q=&cursor=&limit=` | read | The Profile's recipes (authored under it), most recently updated first; `q` = case-insensitive title contains (NFKC, trimmed, whitespace-collapsed, 1–100 chars) |
| `POST /recipes` | write | Create Recipe + version 1 (201, detail DTO) |
| `GET /recipes/{recipe_id}` | read | Detail: current version, ingredients, instructions, nutrition |
| `PATCH /recipes/{recipe_id}` | write | Create a **new** RecipeVersion (200, detail DTO) |
| `GET /recipes/{recipe_id}/nutrition` | read | Current version's nutrition, with per-ingredient breakdown |
| `GET /recipes/{recipe_id}/versions?cursor=&limit=` | read | Version history, newest first, `is_current` flagged |
| `GET /recipes/{recipe_id}/versions/{version_id}` | read | One historical version with its own content and nutrition |
| `GET /recipes/{recipe_id}/versions/{version_id}/nutrition` | read | That version's nutrition, with breakdown |
| `GET /recipe-variants?base_recipe_id=&cursor=&limit=`, `GET /recipe-variants/{variant_id}` | read | Personalized variants of this Profile (read only) |

**Authorization** — transcribed from `20260825121500_rls_recipes.sql` / `can_read_recipe` / `can_manage_recipe`, never broadened: *read* = any scope on the authoring Profile (`full_management`, `view_only`, `pediatric_weight_management` — the latter per `20260825121900`); *write* = `full_management` only (a direct adult owner resolves to `full_management`). No scope → `404` (non-disclosing); a scope that does not cover the operation → `403`. A revoked guardian has no scope. Every route filters on `created_by_profile_id = profile_id` in addition to RLS, so a recipe is never reachable through another Profile's path; `shared_library` recipes authored elsewhere are not listed (no public/community discovery). New recipes are always `private`; `visibility` is not settable in this layer.

**Create** — body `{ title, description?, servings, ingredients: [...] (1–100), instructions?: [text] (0–100) }`. Array order is authoritative: ingredient `sort_order` and instruction `step_number` are assigned 1..n; clients cannot send order numbers, `match_status`, `match_confidence`, `visibility` or version numbers (undeclared fields are stripped).

**Ingredient representation** — `{ text, food_id?, serving_id?, quantity?, unit? }`, stored in `RecipeIngredient`:
- `text` → `raw_ingredient_text` (the line as written, immutable provenance).
- `food_id` → the canonical Food the user selected; stored as `match_status: matched` (a user-confirmed match, `match_confidence: null`). Omitted → the ingredient is kept as text only, `match_status: unmatched`, `food_id: null` — never force-matched to a Food.
- Amount: `quantity + unit` (an exact Layer 5A registry code — `g`, `kg`, `ml`, `cup_us`, …; synonyms and ambiguous `cup`/`tbsp` are rejected, as in §15) **or** `quantity + serving_id` (a FoodServing that must belong to `food_id`; new column `food_serving_id`) **or** `quantity` alone (a count such as "2 eggs") **or** nothing ("salt to taste"). `unit` and `serving_id` are exclusive; either requires `quantity`. `quantity` is finite, `> 0`, `≤ 1,000,000`.
- The quantity is **recipe-specific input**: it never creates or changes a `FoodServing`, `Food` or `FoodNutrient` (Layer 5C authority). No calculated nutrient value is stored on a RecipeIngredient.
- Invalid references are `400` with the path: unknown `food_id` (`ingredients.N.food_id`), a serving that does not exist or belongs to another food (`ingredients.N.serving_id`). The database enforces the same (`fk_recipe_ingredient_food_serving`, `recipe_ingredient_serving_requires_food`, `recipe_ingredient_unit_xor_serving`, `recipe_ingredient_amount_requires_quantity`).

**Yield / servings** — `RecipeVersion.servings`, a positive serving count (fractional allowed, max 1000); zero, negative, NaN, Infinity and non-numbers are `400`. Required on create. A version with no yield (possible only for future imported data) reports `per_serving: null`, `per_serving_status: "servings_not_defined"`; per-serving is never computed by assuming one serving.

**Versioning** — `RecipeVersion`, `RecipeIngredient`, `RecipeInstruction` are immutable (no client UPDATE/DELETE grant; Layer 1 `prevent_update` triggers block UPDATE for everyone). `PATCH` never edits a version: fields omitted from the body are carried over from the current version (`ingredients`/`instructions`, when present, replace the whole list; carried-over ingredients keep their stored match state), then `create_recipe_version()` writes version n+1 with new ingredient/instruction rows and moves `Recipe.current_version_id` (and `canonical_title`) **in one transaction**. The function is `SECURITY INVOKER` — each statement runs under the caller's existing RLS policies; it adds atomicity and serialized version numbering (`SELECT … FOR UPDATE` on the recipe), not privileges. `Recipe.current_version_id` must reference a version of the same recipe (`trg_recipe_current_version_belongs`). Concurrency: an edit is always based on the version it read; if another version became current in between (or `expected_current_version_id` is stale) the write is refused with `409 CONFLICT` and nothing is created.

**Recipe nutrition** — computed on read through the Layer 5B engine, never by recipe-specific arithmetic and never by AI (`recipe.nutrition.ts`):
```
RecipeVersion → its RecipeIngredients (sort_order)
  → confirmed Food + quantity + unit | FoodServing
  → Layer 5A normalization → Layer 5B source resolution & scaling (calculateItem)
  → aggregateNutrients                        = whole_recipe
  → divideAggregate(servings)                 = per_serving (exact rational division)
  → Layer 5C projectAggregateSummary          = summary for each
```
Response (`/nutrition`; the detail DTO embeds the same object without `ingredients`):
```
{ recipe_id, recipe_version_id, version_number, is_current,
  calculation_version, conversion_version, precision, servings,
  ingredient_count, calculated_ingredient_count,
  whole_recipe: { summary: { energy_kcal, protein_g, carbohydrate_g, fat_g, fiber_g },
                  item_count, coverage_summary, nutrients: [ …§15 aggregate entries… ] },
  per_serving:  { servings, summary, item_count, coverage_summary, nutrients } | null,
  per_serving_status: available | servings_not_defined,
  ingredients: [{ ingredient_id, index, nutrition_status, calculation: <§15 item> | null }] }
```
`missing[].index` / `ingredients[].index` is the ingredient's 0-based position.

**Completeness** — §15 semantics per nutrient, whole recipe and per serving alike: `complete` (every ingredient resolved), `partial` (some; the value is a **lower bound**), `unavailable` (none; `value: null`). A known zero stays `0`/`is_zero: true`; unknown is never 0. Per-serving keeps the whole-recipe coverage (dividing never makes a partial total complete). **An ingredient that cannot be calculated is never dropped**: it enters the aggregate with every nutrient `item_unresolved` (a new engine status for items that never reached the engine), so it keeps the totals partial/unavailable. Its `nutrition_status` says why: `food_unmatched`, `food_needs_confirmation` (a proposed but unconfirmed match — never counted, Master §18), `food_unavailable`, `quantity_missing`, `unit_missing`. A calculated ingredient can still have individual nutrients unresolved for §15 reasons (`no_data`, `ambiguous_nutrient_source`, `basis_unreconcilable`, …).

**Summary & micronutrients** — the five summary fields for both whole recipe and per serving are the Layer 5C projection of those aggregates (no separate calculation; no 4/4/9 energy). Micronutrients are in the same generic `nutrients[]` (key + `nutrient_role`); per-serving micronutrients are the same exact division of the whole-recipe value. No second engine.

**Authority** — recipe nutrition uses only what §15/§16 already permit (authoritative FoodNutrient records; `ai_matched` serving/density paths are `non_authoritative_quantity`). Creating or editing a recipe writes only recipe rows; it never writes Food, FoodServing, FoodNutrient or density data.

**Historical reproducibility** — every version keeps its own immutable title, yield, ingredients (Food, quantity, unit/serving, order) and instructions; its nutrition is always calculated from **that** version's ingredients and yield, so editing a recipe never changes what an older version reports. Nutrition is not persisted: it is recomputed with the current reference data and rule set (`calculation_version`/`conversion_version` are returned). If global reference values are corrected later, a recomputed historical version reflects the correction; a frozen per-meal nutrition snapshot belongs to Meal Logging.

**Future compatibility (not built).** *Meal planning:* a future PlannedMeal can reference an exact `Recipe` + `RecipeVersion` (+ `RecipePersonalizedVariant`) and a serving count; version ids are stable and version content immutable (`MealItem` already references `recipe_version_id`/`recipe_personalized_variant_id`). *Grocery:* each ingredient keeps its structured identity (`food_id`), `quantity`, `unit` or `serving_id`, order and original text, with the version's yield and the source recipe/version, so shopping requirements can later be derived without re-parsing text or reading nutrition totals.

**Personalized variants** — read only. A variant references its base Recipe and base RecipeVersion, belongs to one Profile (read: `full_management`, `view_only`, `pediatric_weight_management` per RLS), and never overwrites the base. `adjustments_payload` is returned as stored; its structure is not specified (Data Dictionary §23), so creating/editing variants and variant nutrition are **deferred**.

**Deferred** — `DELETE`/archive (Data Dictionary §19 defers shared-library deletion implications to `10_Recipe_Library.md`; RLS still permits a manager to delete, but no endpoint exposes it); visibility changes and shared-library/community discovery; RecipeCategory/RecipeTag/RecipeRating (Data Dictionary §34) and favorites (no approved entity); ingredient preparation/notes fields (none in the schema — kept in `text`); variant mutation and nutrition; nutrition snapshots; URL/social import, AI extraction/matching, OCR, barcode/product.

---

## 18. Phase 2 Layer 7A — Food & Meal Logging Core (implemented)

Records what a Profile **actually consumed**, using the existing `MealLog`/`MealItem` model (no second meal system, no planning entities). Every consumed item carries an immutable **nutrition snapshot** recorded at logging time, so history never changes when reference data or recipes change. Same authentication → API authorization → RLS chain, error envelope and cursor pagination as §12–§17. Migration: `20261002120000_meal_logging_core.sql`. Code: `api/src/domain/meals/`.

**Actual consumption vs planning.** Logging writes items directly as `consumed` (the server calculates the snapshot first); it does not walk `draft → planned → confirmed → consumed`, which remains the lifecycle for the future Meal Planning workflow. No planned/confirmed state is used here, and no MealPlan/PlannedMeal entity exists.

**Endpoints** (all under `/v1/profiles/{profile_id}/meals`):

| Method & path | Scopes | Purpose |
|---|---|---|
| `GET /?from=&to=&cursor=&limit=` | read | Meal history, newest local day first; `from`/`to` filter `logged_date` (inclusive) |
| `POST /` | write | Create a MealLog, optionally with its first items, **atomically** (201) |
| `GET /{meal_log_id}` | read | Meal detail: every item (active and superseded) + meal nutrition summary |
| `GET /{meal_log_id}/nutrition` | read | Meal aggregate with all nutrients, plus each item's summary |
| `POST /{meal_log_id}/items` | write | Add consumed items atomically (201, meal detail) |
| `GET /{meal_log_id}/items/{meal_item_id}` | read | One item with its full recorded nutrients and provenance |
| `POST /{meal_log_id}/items/{meal_item_id}/correct` | write | Atomic correction (201, the new item) |

No `PATCH`/`PUT`/`DELETE` of items, no void/remove, no planning endpoints.

**Authorization** — transcribed from `20260825121600_rls_meals.sql` and `20260825121900_rls_pediatric_weight_management.sql`, never broadened: *read* = `full_management`, `view_only`, `pediatric_weight_management`; *write* (log, add, correct) = `full_management`, `pediatric_weight_management` (the approved matrix grants pediatric scope nutrition logging; this layer is logging only — no targets, deficits, advice or AI). `view_only` → `403` on writes; no scope / revoked guardian → `404`. Routes filter on `(meal_log_id, profile_id)` in addition to RLS.

**Create / add request.**
```
POST /meals  { meal_type: breakfast|lunch|dinner|snack|other, logged_date: "YYYY-MM-DD",
               local_timezone: "Asia/Dubai", notes?, consumed_at?, items?: [item] (0–50) }
POST /meals/{id}/items  { consumed_at?, items: [item] (1–50) }
item = { type: "food",   food_id, quantity, unit | serving_id, consumed_at? }
     | { type: "recipe", recipe_id, recipe_version_id, servings, consumed_at? }
```
A request-level `consumed_at` is the default for items without their own. Any invalid item rejects the whole request (`400`, every issue with its path) and nothing is written.

**MealItem Food/Recipe invariant** (database-enforced): an item is a **Food item** (`food_id`, no `recipe_version_id`) or a **Recipe item** (`recipe_version_id`, no `food_id`/`food_serving_id`/`unit`) — never both, and a consumed item never neither (`meal_item_single_source`, `meal_item_consumed_has_source`, `meal_item_recipe_amount`).

**Quantity/unit semantics.** Food item: `quantity` + `unit` (an exact Layer 5A registry code; synonyms and ambiguous `cup`/`tbsp` rejected, as in §15) **or** `quantity` × a `FoodServing` that must belong to that Food (composite FK `fk_meal_item_food_serving_food`); exactly one (`meal_item_unit_xor_serving`, `meal_item_consumed_food_amount`). Recipe item: `quantity` = servings of that RecipeVersion's yield (fractional allowed, `> 0`, ≤ 100); a version without a yield cannot be logged. Quantities are finite and positive (NaN/Infinity rejected). An explicit amount such as "125 g chicken" is MealItem transaction data: it **never** creates or changes a global FoodServing, and logging never writes Food, FoodServing, FoodNutrient or density data.

**Same-Profile Recipe rule.** A recipe item may reference only an exact RecipeVersion of a Recipe authored by the **same Profile** (`recipe_id` + `recipe_version_id` must match: `400` otherwise); enforced in the database too (`meal_item_recipe_same_profile`). Shared/community consumption is future work. The exact `recipe_version_id` is stored permanently; history never resolves to `Recipe.current_version_id`.

**Historical nutrition snapshot.** `MealItem.nutrition_snapshot` (jsonb), `nutrition_calculation_version`, `nutrition_calculated_at` — required on every consumed item (`meal_item_consumed_snapshot`) and immutable. Contents (`snapshot_version: meal-item-snapshot-7a.1`):
- `source`: Food (`food_id`, `canonical_name`, `quantity`, `unit`, serving id/description/canonical quantity/source) or Recipe (`recipe_id`, `recipe_version_id`, `version_number`, title, yield, `servings_consumed`);
- `nutrients[]`: per nutrient — id, key, role, unit, `coverage` (complete/partial/unavailable), status, and the **exact** value as a fraction string (`"93/2"`), null when unknown;
- `provenance`: the Layer 5B item result (normalized quantity, conversion steps, serving/density sources, selected FoodNutrient records with source/authority/basis, excluded/ambiguous candidates) for a Food, or the Layer 6A recipe nutrition (whole, per serving, per-ingredient breakdown) for a Recipe;
- `calculation_version` (`nutrition-calculation-5b.1`), `conversion_version` (`conversion-5a.1`).

Food item values = the §15 engine result; Recipe item values = Layer 6A per-serving × servings (engine `multiplyAggregate`), keeping the recipe's own completeness (a nutrient partial across the recipe's ingredients stays partial). Later changes to Food, FoodServing, FoodNutrient, density, recipes or `Recipe.current_version_id` do not touch a recorded snapshot; a new item logged afterwards uses the current reference data.

**Meal nutrition aggregation.** Computed from the **active** items' snapshots only — `status = consumed` and not superseded — never recalculated from reference data. It uses the Layer 5B engine's `aggregateCoverage` (same nutrient-unit normalization, exact rational sums, completeness rules; incompatible units such as kcal/kJ are never added), one rounding at output (6 dp, half-up), and the Layer 5C summary projection (`energy_kcal`, `protein_g`, `carbohydrate_g`, `fat_g`, `fiber_g`). Coverage per nutrient: `complete` = every active item has a complete value; `unavailable` = none has a value (`null`, never 0); otherwise `partial` (a lower bound). An item that is itself partial (e.g. a recipe with an unknown ingredient) contributes its lower bound and is listed in `missing[]` as `partial_contribution`. Nutrient definitions come from the snapshots themselves, so history does not depend on the live vocabulary. Response: `{ basis: "recorded_snapshots", precision, active_item_ids, excluded_item_ids, summary, item_count, coverage_summary, nutrients[] }` (`missing[].index` is the position in `active_item_ids`).

**consumed_at vs created_at; local day.** `consumed_at` is when the food was eaten — supplied by the client (item or request level) as an ISO 8601 instant **with an offset or Z**, not more than 5 minutes in the future; `created_at` is when the record was written. `MealLog.local_timezone` is an **IANA identifier** (`Asia/Dubai`, `Europe/London`, `America/New_York`, `UTC`); offsets (`+04:00`) and abbreviations (`EST`) are rejected, in the API and the database (`meal_log_integrity`). `logged_date` is the Profile-local calendar date under `local_timezone`, and every consumed item's `consumed_at` must fall on it in that zone (API `400` on `items.N.consumed_at`; database `meal_item_consumed_local_day`). Once a meal holds consumed items, its `logged_date`/`local_timezone` cannot change. There is no Profile default timezone yet (future Preferences). A future Daily Tracker answers "what did this Profile eat on 2026-09-28 in their local day" with `logged_date` (indexed with `profile_id`).

**Correction transaction.** `POST …/items/{id}/correct` `{ correction_reason (1–500 chars, required), item }` → `correct_meal_item()` in one transaction: lock the original (it must be consumed and not yet superseded — else `409`), insert the new consumed item with its **own** snapshot, `corrects_meal_item_id` and `correction_reason`, set the original's `superseded_by_meal_item_id`, and write the AuditEvent; any failure persists nothing. The correction's `consumed_at` defaults to the original's. A correction can itself be corrected (a chain); an item can be superseded only once (`uq_meal_item_corrects`). Database guarantees: a correction must target a consumed, unsuperseded item of the same meal (`meal_item_correction_target`), must supersede it before commit (deferred `meal_item_correction_completed`), and the supersession UPDATE may change **only** `superseded_by_meal_item_id`, only to a correction of that item (redefined `enforce_meal_item_status_transition`). Both rows stay stored and independently queryable; meal totals count only the latest.

**Correction audit.** Written by the `AFTER UPDATE` trigger `trg_meal_item_correction_audit` (SECURITY DEFINER), which fires only on the one legitimate supersession and derives every field itself: `actor_account_id = auth.uid()`, `actor_type = user`, `event_type = meal_item_corrected`, `subject = meal_item/<original id>`, payload `{ original_meal_item_id, correction_meal_item_id, meal_log_id, profile_id }` — ids only, no quantities, nutrition, notes or reason text. Clients still have no SELECT/INSERT on `audit_event`; the trigger cannot be invoked directly, so actor, profile, event type, target and payload cannot be forged. AuditEvent remains append-only.

**Notes.** `MealLog.notes` — optional, trimmed, ≤ 2000 characters; Profile-scoped meal data, never nutrition input, not sent to AI.

**DTOs.** Item: `{ id, meal_log_id, source_type: food|recipe, food: { food_id, canonical_name } | null, recipe: { recipe_id, recipe_version_id, version_number, title } | null, amount: { quantity, unit, serving_id, serving_description } | { servings }, status, consumed_at, created_at, is_active, logged_by_actor_type, correction: { corrects_meal_item_id, superseded_by_meal_item_id, correction_reason }, nutrition: { basis: "recorded_snapshot", snapshot_version, calculation_version, conversion_version, calculated_at, summary, coverage_summary } }` — names and figures come from the snapshot, as recorded. Item detail adds `nutrition.nutrients[]` and `nutrition.provenance`. Account ids are not exposed; `status_changed_by_account_id` and the AuditEvent hold who logged/corrected.

**Future compatibility (not built).** A future PlannedMeal links to actual consumption by referencing the consumed MealItem(s) (and may reference the same exact `recipe_version_id`); planned and actual stay separate records. The Daily Tracker aggregates active consumed items' snapshots per `(profile_id, logged_date)` with the same `aggregateCoverage`.

**Trust boundary — application-authoritative snapshots.** Consumed nutrition snapshots are server-generated historical records. The supported write path is *client → `/v1` API → deterministic nutrition engine → user-scoped Supabase connection → RLS → MealItem snapshot*. Clients submit consumption facts (Food or exact RecipeVersion, quantity, unit/serving, `consumed_at`, meal context), never nutrition totals: no request schema on these endpoints declares `nutrition_snapshot`, `nutrition_calculation_version` or any nutrient value, so under the unknown-field policy (§12, `middleware/validate.ts`) such fields are stripped before the service runs, and the snapshot is always computed by the engine — for logging and for corrections alike (tested). **Known limitation:** the API writes with the caller's own user-scoped database identity, so an Account that already has write permission for a Profile can technically call Supabase directly (e.g. `log_meal_items()`) and store a correctly shaped but fabricated snapshot for that Profile. PostgreSQL cannot prove a snapshot came from the TypeScript engine, so the guarantee is **application-authoritative, not cryptographically attested**. The limitation is confined to Profiles the Account already manages; it does not permit cross-Profile or cross-Account access, RLS bypass, editing an existing consumed snapshot, breaking correction immutability or the correction chain, or modifying global Food/Nutrient reference data — all of which remain database-enforced. **Possible future hardening (recorded, not designed or approved):** server-signed consumed snapshots — e.g. an API-held signing key with key id/version, secret storage such as Supabase Vault, pgcrypto verification in the database, canonical payload serialization, key rotation and optional replay/nonce protection — subject to a separate architecture/security review.

**Deferred.** Void/remove of a consumed item (no approved semantics; no DELETE); Profile default timezone; logging `RecipePersonalizedVariant`s (column exists, not accepted); editing `meal_type`/`notes` after creation; database-pushed pagination (meal history uses the shared 1000-row in-memory convention).

---

## 19. Phase 2 Layer 7B — Daily Nutrition Tracker (implemented)

A **read model** answering "what did this Profile consume on this local calendar day, and how does it compare with the Profile's effective targets". It computes nothing authoritative, persists nothing and writes nothing (no MealLog, MealItem, EffectiveTargetSnapshot, Goal, target, Food, Recipe or AuditEvent row — tested). No schema change. Code: `api/src/domain/dailyTracker/`.

**Endpoint.** `GET /v1/profiles/{profile_id}/daily-tracker?date=YYYY-MM-DD&timezone=<IANA>` — both required. `date` is the Profile-local calendar day; `timezone` is the caller's IANA zone, used **only** to decide whether `date` is the current local day (there is no Profile default timezone and no server-local "today"). A `date` after the current local date in `timezone` is `400`. Read scopes: `full_management`, `view_only`, `pediatric_weight_management` (the existing meal and target read policies); no scope / revoked → `404`. GET only.

**Local-day semantics.** A day's meals are the MealLogs with `logged_date = date` (Layer 7A: `logged_date` is the local day under each MealLog's own `local_timezone`, and every consumed item's `consumed_at` falls on it). Meals are never grouped by UTC date: the same instant logged in Asia/Dubai and America/New_York lands on the respective local dates (tested). A day can contain meals logged in different zones (travel); each meal reports its `local_timezone`.

**Actual intake — snapshot-only.** MealLogs of the day → **active** consumed MealItems (`consumed`, not superseded; draft/planned/confirmed/skipped/cancelled and superseded originals never count) → their immutable Layer 7A `nutrition_snapshot`s → `aggregateSnapshots` (engine `aggregateCoverage`: nutrient-unit normalization, exact arithmetic, completeness) → one rounding at output → Layer 5C summary (`energy_kcal`, `protein_g`, `carbohydrate_g`, `fat_g`, `fiber_g`, each with value/null, coverage, status) plus every nutrient. Nothing is recalculated from Food, FoodServing, FoodNutrient, density or recipes: later reference-data changes or recipe edits leave a day unchanged (tested). A correction replaces its original in the totals (counted once). `actual.basis` is `recorded_snapshots`, or `no_consumption` for a day with no active items — then every nutrient is a **known zero** (`value: 0`, `is_zero: true`, `coverage: complete`), distinct from unknown data inside consumed items (which stays partial/unavailable, never 0). Viewing an empty day creates no rows.

**Target context (amended by Layer 10A, §25).** The day's `daily_tracking` EffectiveTargetSnapshot if one was captured — for today as well (`target.status: daily_snapshot`, `target.context: daily_snapshot`, `target.daily_snapshot { id, local_date, local_timezone, snapshot_reason, captured_at }`); otherwise, for the **current local day only**, the single EffectiveTargetResolver (`status: current`, `context: live_current_target`; sources `clinician_target` > `user_target`; no derived/TDEE/pediatric/wearable targets); otherwise `historical_target_unavailable` with no fields and no comparison — never today's target, never reconstructed. `target.fields[]` carries `field_name`, `value`, `unit`, `source`, `source_reference` (the target row id — no account ids); `target.unresolved_fields[]` the resolver's (or the snapshot's) unresolved rows. The GET never creates a snapshot.

**Target-to-nutrient mapping** (explicit, never guessed; *superseded by Layer 7C — see §20: targets are now canonical keys*). A resolved field is compared with a nutrient only if its `field_name` is a canonical nutrient key (Layer 5C: `protein`, `iron`, `vitamin_d`, …) and its unit converts exactly to that nutrient's reporting unit (g/mg/mcg; kcal only to kcal), or its `field_name` is a Layer 5C summary field (`energy_kcal`, `protein_g`, `carbohydrate_g`, `fat_g`, `fiber_g`) with exactly that field's unit. Anything else is listed in `comparison.unmapped_targets[]` with a reason: `unknown_field` (e.g. `calories`), `incompatible_unit` (e.g. carbohydrate in kcal, `energy_kcal` in kJ), `duplicate_target_for_nutrient` (e.g. both `fat` and `fat_g` — neither is compared), `invalid_value`. Target field names remain free-form at write time (§13); an approved target-field vocabulary is still outstanding.

**Comparison contract** (`comparison.nutrients[]`, one per mapped target; values in the nutrient's reporting unit; exact arithmetic, rounded at output; measurement only — no judgemental labels):

| actual coverage | relation | `comparison_status` | `remaining` | `remaining_at_most` | `over_target_by` | `over_target_by_at_least` |
|---|---|---|---|---|---|---|
| complete | A < T | `below_target` | T − A | null | 0 | null |
| complete | A = T | `at_target` | 0 | null | 0 | null |
| complete | A > T | `above_target` | 0 | null | A − T | null |
| partial (A is a lower bound) | A < T | `undetermined` | **null** | T − A | null | null |
| partial | A = T | `at_or_above_target` | 0 | null | null | null |
| partial | A > T | `above_target` | 0 | null | null | A − T |
| unavailable | — | `actual_unavailable` | null | null | null | null |

`remaining` is never negative and is exact only when actual intake is complete; a partial total yields at most an upper bound on what remains. Each entry also carries `actual` (value, coverage) and `target` (converted value, `field_name`, `source`, `source_reference`, original value/unit). Micronutrients follow the same contract; nutrients without a target appear only in `actual`.

**Response.**
```
{ profile_id, date, timezone, is_current_day, meal_count, active_item_count,
  actual: { basis: recorded_snapshots|no_consumption, precision, conversion_version, summary, item_count, coverage_summary, nutrients[] },
  target: { status: current|daily_snapshot|historical_target_unavailable, context: live_current_target|daily_snapshot|historical_target_unavailable, daily_snapshot, resolver_version, resolved_at, implemented_sources, unresolved_fields[], fields[] },
  comparison: { status: available|historical_target_unavailable, nutrients[], unmapped_targets[] },
  meal_groups: [{ meal_type, meals: [{ id, meal_type, logged_date, local_timezone, notes, created_at,
                                       active_item_count, items: [active item DTOs, §18], nutrition: { summary, item_count, coverage_summary } }] }] }
```
`meal_groups` follow the order breakfast, lunch, dinner, snack, other and include only types present. Only active items appear; correction history stays on the Meal APIs (§18). No account ids, RLS scope, audit or security data is returned.

**Performance.** Per request: profile scope check, one `meal_log` query for the day, one `meal_item` query for all of that day's meals, the nutrient vocabulary, and (current day only) the resolver's two target queries — no per-item queries, no caching. The shared 1000-row safety bound applies to a day's meal logs and items (far above a real day); no pagination is needed for a single day and none is introduced.

**Deferred.** Historical target comparison (needs a day-applicable target snapshot policy — §4.5 of the Data Model); an approved target field vocabulary (`calories` etc.); a Profile default timezone / "today" convenience endpoint; day ranges and trends; planned-vs-actual, adherence and goal scoring; wearable-adjusted targets.

---

## 20. Phase 2 Layer 7C — Canonical Nutrition Target Vocabulary (implemented)

One vocabulary connects NutritionTarget / ClinicianTarget → EffectiveTargetResolver → Nutrient vocabulary → Daily Tracker (and future planning/adherence). No calculation, formula or new target source is introduced. Migration: `20261003120000_canonical_target_vocabulary.sql`. Code: `api/src/domain/nutritionTargets/targetVocabulary.ts`.

**Canonical target keys = the Layer 5C canonical nutrient keys** (§16), each stored in that nutrient's reporting unit: `energy` (kcal); `protein`, `carbohydrate`, `fat`, `fiber` (g); `sodium`, `potassium`, `calcium`, `iron`, `magnesium`, `zinc`, `vitamin_c`, `vitamin_e`, `thiamin`, `riboflavin`, `niacin`, `vitamin_b6` (mg); `vitamin_a`, `vitamin_d`, `vitamin_k`, `folate`, `vitamin_b12` (mcg). No target identity exists for a nutrient outside that vocabulary. **Energy:** the only energy target identity is `energy` in kcal; "Calories" is user-facing wording only.

**Accepted input aliases** (exact match only — no fuzzy/case-insensitive matching; responses always use canonical keys):
- `calories`, `calorie` → `energy` (require unit kcal)
- `carbs`, `carbohydrates` → `carbohydrate`
- `<key>_<unit>` for every canonical key with its reporting unit (require exactly that unit): `energy_kcal`, `protein_g`, `carbohydrate_g`, `fat_g`, `fiber_g`, `sodium_mg`, `potassium_mg`, `calcium_mg`, `iron_mg`, `magnesium_mg`, `zinc_mg`, `vitamin_a_mcg`, `vitamin_c_mg`, `vitamin_d_mcg`, `vitamin_e_mg`, `vitamin_k_mcg`, `thiamin_mg`, `riboflavin_mg`, `niacin_mg`, `vitamin_b6_mg`, `folate_mcg`, `vitamin_b12_mcg`.

**Normalization on write** (`POST …/nutrition-targets`, `POST …/clinician-targets`, after the scope check so 403 still precedes 400): the field name is resolved to its canonical key and the value converted **exactly** to the reporting unit within g/mg/mcg (unit spellings `µg`/`ug`/`microgram(s)` accepted; e.g. `iron 8000 mcg` → `iron 8 mg`, `sodium 1.5 g` → `1500 mg`). Never converted: kcal ↔ kJ, IU ↔ mass, mass ↔ energy (`protein 100 kcal` is `400`). Rejections are `400 VALIDATION_ERROR` with `path` `field_name` (unknown key, e.g. `phosphorus`, `resolver_calories`), `unit` (incompatible, or not the unit an alias names) or `value` (≤ 0 / non-finite). The stored row is canonical (`field_name: "energy", unit: "kcal"`). History (`…/history?field_name=`) accepts a canonical key or alias and returns every stored name of that key (including pre-7C rows); any other well-formed name matches exactly.

**Database backstop.** A `BEFORE INSERT` trigger on both tables (`enforce_canonical_target`) requires `field_name` to be a `nutrient.canonical_key` and `unit` to equal that nutrient's `unit`, for every writer. It applies to new rows only.

**Existing rows (normalization strategy).** Rows written before this layer are **not rewritten**. The resolver interprets them through the same alias map (`calories 1800 kcal` → `energy 1800 kcal`, `source_reference` = that row); a row it cannot interpret is reported in `unresolved_fields` with `unknown_target_key`, `incompatible_unit` or `invalid_value`, and two active rows of one source for the same key are `conflicting_rows`. A new canonical target supersedes that Profile's active rows stored under an alias of the same key (e.g. a new `energy` supersedes a legacy `calories`) — supersession sets only `is_active`/`superseded_at`, as before; unknown legacy names are left as they are. The alias map is stored in `target_field_alias` (no client access) and verified identical to the code map by a test.

**EffectiveTargetResolver** (`resolver_version: phase2-canonical-target-keys-v2`): `resolved` is keyed by canonical key, values in the reporting unit; precedence is unchanged (clinician_target over user_target, field by field; safety-rule and profile-derived levels still not implemented, no formulas). For each key, the highest-precedence source holding any row for it decides: a single interpretable row resolves; a conflicting or uninterpretable row leaves the key unresolved rather than letting a lower source silently fill it. New response field: `unresolved_fields: [{ field_name, source, source_reference, reason }]`.

**Daily Tracker** (§19): targets are matched to nutrients by canonical key (the unit is re-checked defensively). A target entered as `calories = 1500 kcal` is stored and resolved as `energy`, compared with energy, and never appears in `unmapped_targets`; `unmapped_targets` now carries only the resolver's `unresolved_fields` (legacy rows). Comparison and completeness semantics are unchanged. This supersedes §19's earlier "Target-to-nutrient mapping" paragraph (its `unknown_field`/`duplicate_target_for_nutrient` reasons no longer occur).

**Pediatric boundary.** Vocabulary only: no pediatric or adult calorie targets, formulas or deficits are defined; `pediatric_weight_management` keeps exactly its existing NutritionTarget write and read access.

**Deferred.** Plausible value ranges per key (Data Dictionary "plausible range per field"); kJ and IU target inputs (need approved conversion policies); a cleanup/migration tool for legacy non-canonical rows (currently interpreted or reported at read time); historical target snapshots (§19, Data Model §4.5).

---

## 21. Phase 2 Layer 8A — Meal Planning Core (implemented)

Planned **intent**, in a domain separate from actual consumption (Master §6.6; Data Model §3.5; Data Dictionary §35). Planning never creates or changes MealLog/MealItem, Food/FoodServing/FoodNutrient, recipes or EffectiveTargetSnapshots (tested). `26_Meal_Planning.md` is not in the repository; the behaviour below is the approved Layer 8A decision set. Migration: `20261004120000_meal_planning_core.sql`. Code: `api/src/domain/mealPlans/`.

**Endpoints** (under `/v1/profiles/{profile_id}/meal-plans`):

| Method & path | Purpose |
|---|---|
| `GET /?status=&cursor=&limit=` | Plans, newest start date first (shared cursor convention) |
| `POST /` | Create a draft plan `{ name, description?, start_date, end_date, local_timezone }` |
| `GET /{plan}` | Full tree: days → meals → items (every item, flagged), with meal/day/plan nutrition of the current view |
| `PATCH /{plan}` | `name`, `description`, `start_date`, `end_date`, `local_timezone` (draft only), `status` (`completed`/`cancelled`/`archived` — `active` only via /confirm) |
| `GET /{plan}/days` | The plan's days (same tree) |
| `POST /{plan}/days` | `{ plan_date }` — inside the range, once per date |
| `POST /{plan}/days/{day}/meals` | `{ meal_type, scheduled_local_time? (HH:MM), notes?, position?, items?[] }` — meal and items atomically |
| `POST /{plan}/meals/{meal}/items` | `{ items[] }` (1–50) atomically |
| `GET /{plan}/items/{item}` | One item with full nutrients and provenance (including superseded history) |
| `PATCH /{plan}/items/{item}` | Draft/planned only: `quantity`, `unit` or `serving_id`, `servings` (recipe), `position`, `status: planned|cancelled` |
| `POST /{plan}/items/{item}/replace` | A draft replacement of a confirmed current item (body = one item) |
| `GET /{plan}/nutrition` | Per-day and whole-plan planned nutrition + current-target comparison |
| `POST /{plan}/confirm` | Whole-plan confirmation |

No DELETE (cancel draft/planned items; replace confirmed ones); no actual-logging endpoint (Layer 8B).

**Planned items.** `{ type: "food", food_id, quantity, unit | serving_id }` or `{ type: "recipe", recipe_id, recipe_version_id, servings }`, validated like Layer 7A items (exact Layer 5A units; serving belongs to the Food; RecipeVersion belongs to the Recipe; recipe authored by the **same Profile**; the version must have a yield; finite positive amounts). The exact `recipe_version_id` is stored — never `Recipe.current_version_id`. An explicit amount ("150 g chicken") is planned-item data and never creates a FoodServing. The source of an item is fixed; change it by cancelling and adding, or (confirmed) by replacement.

**Item lifecycle.** `draft → planned | confirmed | cancelled`, `planned → confirmed | cancelled`; no `consumed`. **Current plan view** = items that are not cancelled, not superseded, and not a pending (unconfirmed) replacement; meal/day/plan totals use only current items.

**Nutrition.** Draft/planned items are calculated **live** (`basis: live_calculation`) through the Layer 5B engine (Food) or Layer 6A recipe nutrition × servings (RecipeVersion), using the same snapshot builders as Layer 7A — no planning-specific arithmetic; a live value follows current reference data and is not historical truth. Confirmed items are read only from their stored snapshot (`basis: confirmed_snapshot`). Aggregation for meal, day and plan uses the engine's `aggregateCoverage` + Layer 5C summary with complete/partial/unavailable preserved; nothing planned is a known zero (`basis: no_planned_items`). `includes_unconfirmed` flags totals containing live values.

**Confirmation** — `POST /{plan}/confirm` (draft or active plan): the server computes a snapshot (`planned-item-snapshot-8a.1`, with source, exact values, completeness, Layer 5B/6A provenance and `nutrition-calculation-5b.1`/`conversion-5a.1`) for **every** draft/planned item, then `confirm_meal_plan()` — in one transaction — checks that the eligible set and each item's content are exactly what was calculated (else `409`, nothing written), confirms the items, makes confirmed replacements supersede their originals, and moves a draft plan to `active`. Nothing eligible → `400`. Confirmation state is stored per item; narrower confirmation (day/meal/single replacement) can be added later without schema change but is not exposed.

**Confirmed immutability and replacement.** A confirmed item cannot be edited, cancelled or deleted (API `409`; database trigger). `POST …/items/{id}/replace` creates a draft item with `supersedes_planned_meal_item_id`; the original stays current until the next `/confirm`, which confirms the replacement with its own new snapshot and sets the original's `superseded_by_planned_meal_item_id` — the original's snapshot is never recalculated. Both remain retrievable; one live replacement per original; a superseded item cannot be replaced again. Later Food/FoodServing/FoodNutrient/density changes and recipe edits do not change confirmed nutrition (tested).

**Plan lifecycle and dates.** Transitions: draft→active (confirmation) | cancelled; active→completed | cancelled; completed | cancelled → archived; others `409`. No automatic completion. Days/meals/items can be added only to draft/active plans. Date range: draft — shortening that would leave a planned day outside is `409` (nothing is deleted), extension allowed; active — extension only; completed/cancelled/archived — immutable. `local_timezone` (IANA) is fixed once the plan leaves draft.

**Target comparison.** `GET /{plan}/nutrition` compares each **day's** current planned nutrition with the **current** EffectiveTargetResolver output by Layer 7C canonical keys, using the Daily Tracker comparison contract (§19), labelled `target_context: "current_target_at_request_time"` — planning assistance, not a future-day target. The whole-plan total is not compared (multi-day). No EffectiveTargetSnapshot is created. No adherence scoring.

**Authorization** (`33_Security_and_Privacy.md` §8.0/§9.1): read — full_management, view_only, pediatric_weight_management; write — full_management, pediatric_weight_management; view_only `403` on writes; revoked/unrelated `404`. Composite `(id, profile_id)` keys and the same-Profile recipe trigger block cross-Profile injection even for an Account managing several Profiles (tested). Pediatric planning adds no formulas, deficits or advice.

**Trust boundary.** As §18: clients submit planning facts only; request schemas declare no snapshot/nutrition field (undeclared fields are stripped); the database refuses snapshots on unconfirmed items and refuses inserting confirmed items. Snapshots are application-authoritative, not cryptographically attested.

**Extension points.** *Layer 8B:* link stable `planned_meal_item.id` ↔ actual `meal_item.id` in a new relation; neither record is rewritten. *Grocery (Layer 9):* current confirmed items expose Food identity + quantity/unit/serving, or `recipe_id` + exact `recipe_version_id` + servings (whose RecipeIngredients carry structured Food/quantity/unit), plus plan dates and the source planned meal/item.

**Deferred.** Narrower confirmation endpoints; editing/moving planned meals and days (insert-only now); planned→actual linkage and adherence (8B+); AI generation/optimization/substitution; historical target snapshots; grocery lists.

## 22. Phase 2 Layer 8B — Planned vs Actual / Plan Fulfillment (implemented)

Explicit, user-asserted relationships between confirmed planned intent (§21) and actual consumption (§18). Only the relationship is stored; every fulfillment figure is **derived at read time** from stored snapshots. Neither the PlannedMealItem nor the MealItem is modified, nothing is deleted, and MealLog/MealItem, Food/FoodServing/FoodNutrient, recipes and EffectiveTargetSnapshots are never written (tested). No auto-matching, no AI, no adherence score or percentage, no Progress semantics. Migration: `20261005120000_planned_actual_links.sql`. Code: `api/src/domain/mealPlans/planFulfillment*.ts`. Data Model §3.6; Data Dictionary §36.

**Endpoints** (under `/v1/profiles/{profile_id}/meal-plans`):

| Method & path | Purpose |
|---|---|
| `POST /{plan}/items/{item}/actual-links` | `{ meal_item_id, relationship_type: "same_item" \| "substitution" }` → `201 { link, item_fulfillment }` |
| `POST /{plan}/actual-links/{link}/revoke` | Revoke (never delete) → `200 { link, item_fulfillment }` |
| `POST /{plan}/items/{item}/skip` | `{ reason? (≤ 500) }` → `201 { skip, item_fulfillment }` |
| `POST /{plan}/items/{item}/unskip` | Revokes the active skip → `200 { skip, item_fulfillment }` |
| `GET /{plan}/fulfillment` | Whole-plan fulfillment: per day, per current confirmed item, plus unplanned actual items |
| `GET /{plan}/fulfillment/days/{plan_date}` | One plan-local date (inside the plan range, else `400`) |
| `GET /{plan}/items/{item}/fulfillment` | One confirmed item (current or superseded) |

**Link rules** (API pre-check with a precise error; the database trigger enforces the same, concurrency-safe):
- Plan `active` or `completed` (retrospective linking allowed); `draft`/`cancelled`/`archived` → `409`. Historical links of an archived plan stay readable; revocation is also limited to active/completed plans.
- Planned item confirmed and current (not superseded, not cancelled, not draft/planned) → else `409`; an item of another plan → `404`.
- `meal_item_id` must be a MealItem of the same Profile (`400`, path `meal_item_id`), consumed and **active** (a superseded correction record → `409`).
- **Same plan-local day:** the active MealItem's `consumed_at` converted to `MealPlan.local_timezone` must equal the plan day's date (`409`). `MealLog.logged_date`/`local_timezone` are not compared; `scheduled_local_time` is not a requirement; no ±1-day tolerance.
- `same_item` needs the same Food or exact RecipeVersion; `substitution` needs a different one (`400`, path `relationship_type`).
- A skipped item cannot be linked; an item with active links cannot be skipped (`409`).
- A planned item may have several active links; the same consumption (any record of one 7A correction chain) links to a planned item at most once, and actively to at most **one current** planned item across all plans (`409`). Once a planned item is superseded (8A replacement), its actual can be linked to the replacement.

**Derived fulfillment** (`rules_version: plan-fulfillment-8b.1`). For each current confirmed item, active links are resolved through the 7A correction chain to the active MealItem and re-checked: `link_state` = `valid`, `identity_changed_by_correction` (a correction changed Food/RecipeVersion so the stored relationship no longer matches), `consumed_date_changed_by_correction`, or `actual_not_active`. Valid links are counted once per active MealItem (`counted`). `fulfillment_state`, in precedence order:

| State | When |
|---|---|
| `skipped` | an active skip |
| `identity_changed_by_correction` | any active link whose relationship no longer matches the corrected record — relink or substitute explicitly; never auto-converted |
| `fulfilled_with_substitution` | any counted `substitution` link (with a separate `same_item` breakdown when both exist) |
| `fulfilled_exact` / `partial` / `above_planned_quantity` | counted `same_item` links whose summed quantity equals / is below / is above the planned quantity |
| `quantity_not_comparable` | same_item quantities share no exact basis |
| `unlinked` | no counted link |

Quantity bases, first that all sides share: RecipeVersion servings; the declared amount (quantity in its unit, or servings × the serving's canonical amount — so 2 × 30 g slices = 60 g); the recorded normalized g/ml quantity; otherwise not comparable (never guessed; e.g. a 1-cup ml plan vs a gram log). Exact rational arithmetic, rounded at output.

`breakdown` = `{ same_item: { link_count, actual_meal_item_ids, actual_amounts, actual_nutrition, quantity_comparison }, substitution: { link_count, actual_meal_item_ids, actual_amounts, actual_nutrition } }`. `nutrition_comparison` compares the **confirmed planned `nutrition_snapshot`** with the **active MealItems' `nutrition_snapshot`s** only (never recalculated; later Food or Recipe edits change nothing — tested): Layer 5C `summary` for each side with coverage, per-nutrient `planned_value`/`actual_value`/coverages, and `difference` (actual − planned) with `difference_status: actual_minus_planned` only when both sides are complete, else `null` with `not_comparable_incomplete_data`. The response carries `links`, `skip` and `history` (revoked links and skips).

**Plan-level response:** `state_counts`, `days[]` (`items`, `state_counts`, `unplanned_actual_items`), `unplanned_actual_items` — active MealItems (current records of their correction chains only) whose plan-local date is in the plan range and which have no active link to a current planned item, labelled `classification: not_linked_to_current_planned_item` — `unplanned_actual_items_outside_planned_days`, `actual_items_linked_to_other_plans`, `historical_items` (superseded confirmed items that have link/skip history, `is_current: false`), `cancelled_item_ids`, `unconfirmed_current_item_ids`. Superseded items are never counted as current intent; cancelled items are never reported as skipped.

**Authorization** (`33_Security_and_Privacy.md` §8.0/§9.1): read — full_management, view_only, pediatric_weight_management; write — full_management, pediatric_weight_management; view_only `403` on writes; revoked guardians and unrelated Accounts `404` (RLS returns no rows). Not broadened from Layers 7A/8A.

**Deferred.** Automatic or AI matching; allocated quantities across links; adherence/Progress metrics; grocery.

## 23. Phase 2 Layer 9A — Grocery Planning Core (implemented)

Deterministic grocery requirements derived from a MealPlan's **planned intent** (Master §6.7; Data Model §3.7; Data Dictionary §37). One engine — `deriveGroceryRequirements()` (`api/src/domain/groceries/grocery.engine.ts`) — serves both the preview and persisted generation. No nutrition values, Daily Tracker data, actual MealItems or adherence are read; no AI. Migration: `20261006120000_grocery_planning_core.sql`. Code: `api/src/domain/groceries/`.

**Endpoints:**

| Method & path | Purpose |
|---|---|
| `GET /v1/profiles/{profile_id}/meal-plans/{plan}/grocery-preview` | Live derivation, nothing persisted. Draft plan → `preview_type: unconfirmed_plan_preview` (current draft/planned intent, `includes_unconfirmed`); active plan → `active_plan_preview` (confirmed-only, exactly what generation would store, plus `current_grocery_list { id, generation_number, is_stale }`); other states `409` |
| `POST /v1/profiles/{profile_id}/meal-plans/{plan}/grocery-lists` | Generate a new immutable generation from an **active** plan → `201` list detail. No body: any submitted items/quantities/fingerprints are stripped and ignored. Draft/completed/cancelled/archived `409`; nothing confirmed and non-skipped `400` |
| `GET /v1/profiles/{profile_id}/meal-plans/{plan}/grocery-lists` | That plan's generations, newest first (`?status=&cursor=&limit=`) |
| `GET /v1/profiles/{profile_id}/grocery-lists` | All of the Profile's lists (`?meal_plan_id=&status=active|superseded&cursor=&limit=`) |
| `GET /v1/profiles/{profile_id}/grocery-lists/{list}` | One generation with items, sources and staleness |

No PATCH/DELETE; no retailer, product, price, cart, pantry, check-off or manual-item endpoints.

**Contributing items.** Preview of a draft plan: current items (draft/planned). Active-plan preview and generation: current **confirmed** items that are not actively skipped. Never: cancelled, superseded, pending (unconfirmed) replacements. Current items that do not contribute are returned in `excluded_unconfirmed_sources` (reasons `unconfirmed`, `pending_replacement_not_confirmed`) and `excluded_skipped_sources`.

**Derivation** (`calculation_version: grocery-calculation-9a.1`):
- *Direct Food:* `quantity` × `unit` (Layer 5A registry) or `quantity` × FoodServing canonical amount (e.g. 4 × 30 g slice = 120 g). A serving that is not global reference authority, missing, or unusable → `unresolved_conversion`.
- *Recipe:* the exact `recipe_version_id` on the planned item (never `Recipe.current_version_id`); every RecipeIngredient × `planned servings ÷ yield` (e.g. 600 g × 2/4 = 300 g), exact rationals, no intermediate rounding.
- *Ingredient identity:* a Food only when `match_status = matched` with a readable Food; `needs_confirmation` / `unmatched` / missing Food → `unresolved_food` keeping text, amount and source. Quantity-only ("2 slices bread") → `count`; no quantity → `unresolved_quantity`; a legacy ambiguous unit (`cup`, `tbsp`, …) → `ambiguous_unit` with the candidates.
- *Aggregation:* canonical Food id + dimension only (never names). Bases `g`, `ml`, `count`. mass + volume of one Food merge into `g` only via that Food's trusted (global-reference) density; otherwise both components are returned as `incompatible_units` with a reason. `count` never merges with mass/volume. Different Food ids never merge.
- *Output:* `quantity` rounded half-up to 6 dp, with `quantity_exact` ("n/d"). Items are ordered by Food name, Food id, dimension, then unresolved requirements in plan order. Base units are storage/calculation units; display units (e.g. 1.5 kg) are a client concern.

**Item DTO:** `{ id?, position, food { food_id, canonical_name, display_name } | null, display_name, dimension, quantity, quantity_exact, unit, resolution_status, aggregation_status, unresolved_reason, source_count, sources[] }`. **Source DTO:** `{ position, source_type (planned_food | recipe_ingredient), meal_plan_id, meal_plan_day_id, planned_meal_id, planned_meal_item_id, plan_date, meal_type, food_id, food_serving_id, recipe_id, recipe_version_id, recipe_ingredient_id, ingredient_text, ingredient_match_status, source_quantity, source_unit, planned_servings, recipe_yield, scale_factor_exact, scaled_quantity(_exact), contribution_quantity(_exact), contribution_unit, conversion { steps, provenance }, unresolved_reason }`. `summary`: item / resolved / incompatible / unresolved counts, source lines, contributing planned items, direct-Food and recipe-ingredient sources, RecipeVersions.

**List DTO:** `id, profile_id, meal_plan_id, generation_number, status (active | superseded), is_current_generation, supersedes_grocery_list_id, superseded_by_grocery_list_id, superseded_at, generated_at, plan_context { status_at_generation, start_date, end_date, local_timezone }, current_plan_status, calculation_version, conversion_version, fingerprint_version, generated_source_fingerprint, current_source_fingerprint, is_stale, excluded_unconfirmed_sources, excluded_skipped_sources, summary, items`.

**Food display names (Layer 12F correction).** `display_name` on an item is what generation stored; for a Food it is the Food's `canonical_name`, an internal key for USDA foods (`usda-fdc:<fdcId>`), kept as provenance. `food.display_name` is the Food's FoodAlias, ranked as `GET /v1/foods/{id}` ranks it and resolved when read (null without an alias), in the preview, list detail and shopping view (generated and manual items). Stored rows, sources, fingerprints and staleness are unchanged; a list generated earlier shows the alias without regeneration. Meal plan items (§21) and logged meal items (§18, Daily Tracker) carry the same `food.display_name` next to `canonical_name`. Read only, through the caller's RLS-scoped client; FoodAlias is global reference data (`food_alias_select_all`).

**Generations and staleness.** Generation runs `generate_grocery_list()` in one transaction: insert the list (the trigger numbers it, copies the plan context, supersedes the previous active generation), its items and sources — all or nothing; a failure leaves the previous active list active. Generated lists are never edited. `is_stale` compares the list's `source_fingerprint` with the fingerprint of what a generation would use now (`grocery-source-fingerprint-9a.1`: SHA-256 of canonical JSON of the contributing items' ids, day/meal, Food/serving/unit/quantity or Recipe/exact RecipeVersion/servings, and each referenced RecipeVersion's yield and ingredient ids/Food/match status/serving/quantity/unit — membership encodes confirmed/current/skip state). A skip, a confirmed replacement or a new confirmed item makes a list stale; a Recipe edit (new current version), a reference-data change (serving weight, density) or display text does not. Stale is informational — regeneration is explicit.

**Reference-data drift.** The preview uses current reference data; a persisted list keeps the quantities, statuses, traceability and versions computed at generation (tested with a changed FoodServing).

**Authorization** (`33_Security_and_Privacy.md` §8.0/§9.1): read (preview, lists) — full_management, view_only, pediatric_weight_management; generate — full_management, pediatric_weight_management; view_only `403` on generate; revoked guardians and unrelated Accounts `404`. Not broadened from 8A. Pediatric use is operational only (no advice, restriction logic or scoring).

**Layer 9B extension point (implemented — §24).** Separate tables for already-have, purchased/checked state, manual grocery items, user-adjusted shopping quantities and carry-forward on regeneration will reference `grocery_list` / `grocery_list_item`; the immutable generated list stays the baseline those values are interpreted against. **Retailer boundary:** product mapping, prices, carts/checkout, barcode shopping and pantry inventory are later layers and will reference generated items by id, never modify them.

## 24. Phase 2 Layer 9B — Grocery Workflow & User Shopping State (implemented)

Turns an immutable 9A generated GroceryList (§23) into a shopping workflow **without modifying it**. User facts (already-have, intended shopping quantity, purchases, manual items) are separate records bound to one list generation (Master §6.8; Data Model §3.8; Data Dictionary §38). Migration: `20261007120000_grocery_shopping_state.sql`. Code: `api/src/domain/groceries/shopping.*.ts`.

**Endpoints** (under `/v1/profiles/{profile_id}/grocery-lists/{list}`); every write returns `{ …shopping view }`:

| Method & path | Purpose |
|---|---|
| `GET /shopping` | The shopping view (read model below) |
| `POST /items/{item}/already-have` | `{ quantity ≥ 0, unit, note? }` — sets (revokes any previous value) → `201` |
| `POST /items/{item}/already-have/clear` | Revokes the active value → `200` (`409` if none) |
| `POST /items/{item}/shopping-quantity` | `{ quantity ≥ 0, unit, note? }` — the amount you intend to buy → `201` |
| `POST /items/{item}/shopping-quantity/clear` | Revokes it; the target returns to the generated-derived need → `200` |
| `POST /items/{item}/purchases` | `{ quantity, unit, note? }`, or `{ note? }` alone (check-off) → `201` |
| `POST /purchases/{purchase}/revoke` | Undo a purchase event → `200` |
| `POST /manual-items` | `{ name, quantity?, unit?, food_id?, notes? }` (quantity and unit together) → `201` |
| `POST /manual-items/{manual}/revoke` | Remove a manual item (kept as history) → `200` |
| `POST /manual-items/{manual}/purchases` | As for items → `201` |

`unit` = an exact Layer 5A unit code or `count`; ambiguous household units (`cup`, `tbsp`, …) are rejected (`400`). Generated quantities, sources, fingerprints, versions and plan provenance cannot be submitted (undeclared fields are stripped; the tables are not writable). No PATCH/DELETE; no retailer, cart or checkout endpoints.

**Shopping view.** `grocery_list { id, meal_plan_id, generation_number, status, is_current_generation, superseded_by_grocery_list_id, is_stale, generated_at, plan_context, current_plan_status, calculation_version }`, `rules_version: grocery-shopping-9b.1`, `state_writable`, `carry_forward: "none"`, `summary` (status counts for generated and manual items), `items[]`, `manual_items[]`, `removed_manual_items[]`.

Per generated item (every 9A item, including unresolved ones): `grocery_list_item_id`, `food`, `display_name`, `generation_resolution_status`, `generated_quantity { quantity, quantity_exact, unit }` (the immutable baseline, always shown), `already_have { id, input, normalized_quantity, normalized_unit, comparison, unresolved_reason, note, recorded_at }`, `derived_need`, `already_have_surplus`, `shopping_adjustment`, `shopping_target`, `shopping_target_source` (`generated` | `user_adjusted`), `purchased { quantity, unit, counted_purchase_ids, not_counted[], checked_off }`, `remaining_to_purchase`, `over_purchased`, `status`, `purchase_mode`, `history { already_have[], shopping_adjustments[], purchases[] }` (including revoked records). Manual items: `grocery_manual_item_id`, `source: "manual"`, `name`, `food`, `notes`, `input`, `shopping_target`, purchase fields, `status`, `purchase_mode`, `purchases[]`, `revoked_at`.

**Rules** (exact rationals; output rounded half-up to 6 dp):
- `derived_need = max(generated − already_have, 0)`; `already_have_surplus` when already-have exceeds it. Never negative.
- `shopping_target` = the active adjustment (normalized to the item's base when the item has a generated quantity, else its own base), otherwise `derived_need`.
- `purchased` = sum of active purchase events that normalize to the target's base; `remaining_to_purchase = max(target − purchased, 0)`; `over_purchased` when above. Events that do not normalize (count vs mass, mass vs volume without trusted density) and check-offs on a quantity target are listed in `not_counted`, never counted.
- Normalization is Layer 5A only: unit factors; mass ↔ volume only through the Food's trusted (global-reference) density; count never converts; no second conversion engine.
- `status`: `need_to_buy`, `partially_purchased`, `purchased`, `already_have_sufficient` (already-have covers the generated amount), `no_purchase_needed` (adjusted to 0), `comparison_unresolved` (an already-have/adjustment cannot be compared, or an unresolved requirement that has not been checked off).
- `purchase_mode`: `quantity` when the item has (or should have) a comparable quantity — purchases need quantity + unit; `check_off` for a requirement with no quantity (unresolved 9A item without an adjustment, or a manual item without an amount) — purchases are plain check-offs (`400` for the wrong form). An unresolved requirement can be given a shopping quantity and then tracked by quantity; unresolved text is never converted into a Food.

**Generations, staleness, carry-forward.** State belongs to the generation it was recorded on. A stale list (§23) keeps its state and stays writable while it is the current generation. Regeneration creates a clean generation — **nothing is carried forward** (no approved carry-forward policy); the previous generation keeps its state, readable, and becomes read-only (`409`; database `grocery_shopping_list_writable`). State is writable only on the current generation of an `active` or `completed` plan.

**History.** Append + revoke: setting an already-have/adjustment revokes the previous value; clear, remove and purchase undo revoke; nothing is edited or deleted, so what was generated, what the user said they had, what they chose to buy, what they bought and what they added stays explainable.

**Authorization** (`33_Security_and_Privacy.md` §8.0/§9.1): read — full_management, view_only, pediatric_weight_management; write — full_management, pediatric_weight_management; view_only `403` on writes; revoked guardians and unrelated Accounts `404`. 9A permissions unchanged.

**Retailer boundary (not built).** Retailer, RetailerProduct, product matching, price, availability, cart, checkout/order and delivery will be separate records referencing `grocery_list_item` / `grocery_manual_item` ids; they must not add fields to the generated requirement or to these user-state tables' meaning. **Deferred:** carry-forward policy across generations, pantry inventory, barcode shopping, AI optimization/substitution.

## 25. Phase 3 Layer 10A — Historical Target Context & Snapshot Policy (implemented)

Historical TARGET truth for a Profile-local calendar day (Master §8.3; Data Model §4.5; Data Dictionary §11). One target context per Profile + local date, captured explicitly and frozen; no adherence, progress, formulas or recommendations. Migrations: `20261008120000_daily_target_snapshot_reason.sql` (enum value, separate because a new enum value cannot be used in its own transaction) and `20261008120100_daily_target_snapshots.sql`. Code: `api/src/domain/effectiveTarget/`, `api/src/domain/dailyTracker/dailyTracker.service.ts`.

**Endpoints** (under `/v1/profiles/{profile_id}`):

| Method & path | Purpose |
|---|---|
| `POST /target-snapshots` | `{ local_date, timezone }` → `201 { created: true, snapshot }` for the first capture of that Profile/date, `200 { created: false, snapshot }` for any later/retried/concurrent capture of the same date (whatever the time zone) |
| `GET /target-snapshots?from=&to=&cursor=&limit=` | Daily snapshots, newest date first |
| `GET /target-snapshots/daily/{local_date}` | `{ local_date, context: daily_snapshot, snapshot }` or `{ local_date, context: historical_target_unavailable, snapshot: null }` |
| `GET /effective-target-snapshots` | (Layer 4B) every snapshot; rows now include `local_date`, `local_timezone`, `unresolved_fields` |

No PATCH/DELETE. The client supplies only the day context; target values, provenance, resolver version, unresolved fields, payload and reason are server-controlled (undeclared fields stripped).

**Capture rules.** Write scope (owner / full_management). `timezone` must be an IANA identifier; `local_date` must equal the current date in it — past and future dates are `400` (the database refuses them too: `effective_target_snapshot_current_local_date`). The server calls the single `EffectiveTargetResolver` (no second precedence implementation) and stores its canonical-key output, per-field provenance (`source`, `source_reference`; mixed clinician/user sources preserved), `resolver_version`, `resolved_at` and `unresolved_fields`, with `snapshot_reason: daily_tracking`, `local_date`, `local_timezone`. Uniqueness `(profile_id, local_date)` is enforced by a partial unique index; a concurrent loser returns the winner's snapshot. The first capture also freezes the time zone recorded for that day.

**Snapshot DTO:** `id, profile_id, local_date, local_timezone, snapshot_reason, resolver_version, resolved_at, captured_at, fields[{ field_name, value, unit, source, source_reference }], unresolved_fields[{ field_name, source, source_reference, reason }]`. No actor ids.

**Semantics.**
- *Frozen day:* once captured, a day's target context never changes; a target edited later that day changes the live resolver (`GET /effective-target`) immediately, and applies to a later day when that day is captured. No time-segment targets.
- *Daily Tracker (§19):* snapshot → `daily_snapshot` (today too); no snapshot + today → `live_current_target`; no snapshot + past → `historical_target_unavailable`. GET writes nothing, so viewing cannot freeze a day.
- *"No snapshot" vs "field unavailable":* `context: historical_target_unavailable` means no target context exists for the date; a snapshot without a field (or listing it in `unresolved_fields`) means the context exists but that field had no usable target at capture.
- *Legacy days:* no retroactive reconstruction from target-row history (which instant would represent the day would be a guess); they stay `historical_target_unavailable`.
- *Orchestration:* nothing captures automatically (meal logging is unchanged); an official client should call the idempotent capture when establishing today's tracking context.

**Authorization** (`33_Security_and_Privacy.md` §8.0/§9): capture — owner, full_management; read — full_management, view_only, pediatric_weight_management; `view_only`/`pediatric_weight_management` capture `403`; revoked guardians and unrelated Accounts `404`. Pediatric snapshot creation stays denied (existing RLS, unchanged); a child Profile whose only manager is a pediatric guardian therefore accumulates no historical target context.

**Progress/adherence extension point (not built).** Layer 10B can join a date's actual totals (Daily Tracker snapshot-derived) with `GET /target-snapshots/daily/{date}` (or the list) to compare actual vs historical target per day, without re-resolving targets.

## 26. Phase 3 Layer 10B — Progress & Adherence Analytics (implemented)

`GET /v1/profiles/{profile_id}/progress?from=YYYY-MM-DD&to=YYYY-MM-DD&timezone=IANA` — one read-only endpoint returning **three separate sections**; there is no write endpoint and no combined score (`combined_score: null`). `from ≤ to`, at most 92 days, `to` not after the current date in `timezone` (else `400`); the server never assumes its own time zone. Code: `api/src/domain/progress/`. Rules version `progress-analytics-10b.2` (Layer 10B closure; `10b.1` before it). The closure adds one migration (`20261009120000_weight_measurement_single_correction.sql`).

**Response:** `{ profile_id, range { from, to, timezone, days_requested }, rules_version, combined_score: null, plan_fulfillment, nutrition_adherence, goal_progress }`.

**plan_fulfillment** (source `layer_8b_derived_fulfillment`). Plans in status active/completed/archived overlapping the range; for each, the Layer 8B fulfillment read model (§22) is reused as-is — nothing is re-matched. Current confirmed planned items whose plan date is in the range are counted: `counts { confirmed_planned_items, fulfilled_exact, fulfilled_with_substitution, above_planned_quantity, partial, skipped, unlinked, not_comparable (= quantity_not_comparable + identity_changed_by_correction), by_state {all 8 states} }`, in total and per plan (`plans[]`). Superseded planned items (8A replacements) are not current intent and are not counted; corrected actuals resolve through the 7A chain and count once. `rates` (Master §8.5): `denominator { name: "eligible_current_confirmed_planned_items", value }`, `status` (`computed` | `no_eligible_planned_items`) and seven separate rates, each `{ count, denominator, percentage }` — `exact_fulfillment_rate`, `substitution_rate`, `above_planned_quantity_rate`, `partial_rate`, `skip_rate`, `unlinked_rate`, `not_comparable_rate`. `percentage = count ÷ denominator × 100`, exact, rounded half-up once to 6 places; every item falls in exactly one rate, so the counts sum to the denominator. A zero denominator gives `percentage: null` for every rate (not 0). Excluded from the denominator: superseded, cancelled, pending-replacement and unconfirmed items and items outside the range; confirmed skipped/unlinked items are included. There is no combined rate or score. `fulfilled_item_rate: { value: null, status: "deprecated_no_combined_classification" }` — **deprecated**, kept only for contract compatibility; always null. `unplanned_actual_item_count`, `unplanned_actual_items[{ id, plan_local_date }]` (deduplicated across overlapping plans; active chain records only) and `unplanned_actual_nutrition { summary, coverage_summary }` — factual only. An actual linked only to a superseded planned item is unplanned (as in §22).

**nutrition_adherence** (actual source `recorded_meal_item_snapshots`, target source `daily_tracking_target_snapshots`). Per date (`daily[]`, days grouped by `MealLog.logged_date` as the Daily Tracker):
- `target_context`: `daily_snapshot` (the date's Layer 10A snapshot; `target_snapshot { id, local_timezone, resolver_version, captured_at }`) or `target_context_unavailable` — never today's/live target (a current day without a captured snapshot is unavailable here too), never reconstructed.
- `actual`: `recorded_snapshots` summary + coverage, or `no_consumption_logged` (no active consumed items — not treated as zero intake).
- `nutrients[]` for each target field in the snapshot that maps to a nutrient (canonical keys; untargeted nutrients are absent; `unmapped_targets[]` lists the rest): `actual` (with coverage), `target { value, field_name, source, source_reference, … }` (mixed clinician/user provenance preserved), the Daily Tracker `comparison_status` (`below_target`, `at_target`, `above_target`, `at_or_above_target`, `undetermined`, `actual_unavailable`; or `no_consumption_logged`), `remaining`, `over_target_by`, `percentage_of_target` (exact only: complete actual, target > 0; not clamped — 135 stays 135), `percentage_of_target_at_least` (partial actual: a lower bound), `percentage_status` (`exact`, `lower_bound_partial_actual`, `actual_unavailable`, `target_not_positive`, `no_consumption_logged`).
- `range_summary { days_requested, days_with_consumption, days_with_historical_target, days_without_historical_target, days_with_consumption_and_target, days_with_consumption_without_target }`.
- `nutrient_summary[]` per canonical key: `days_with_target`, `days_comparable`, `days_partial_actual`, `days_actual_unavailable`, `days_no_consumption_logged`, `comparison_status_counts`, `average_actual`, `average_target`, `average_percentage_of_target` — averages over **comparable days only** (`averages_basis: comparable_days_only`); unavailable, partial, no-target and no-consumption days are counted, never averaged as zero.
No tolerance band / "met target" flag (none is approved); energy is the canonical `energy` in kcal from the snapshot — never computed from macros, no deficit, no wearable expenditure.

**goal_progress** (`measurement_type: body_weight`, `interpretation: none`). `measurements[]` in the range (by local date of `measured_at` in `timezone`), ordered by `measured_at`, each `{ id, measured_at, local_date, value, unit: kg, source, corrects_measurement_id, state }` with `state` `active` | `superseded_by_correction` | `conflicting_correction`; `active_measurement_count`, `excluded` counts, `first_active`, `latest_active`, `absolute_change_kg` (latest − first; null with fewer than two). `goals[]` (active Goals): `goal_type` as stored, `target_weight_kg`, `target_date`, `measurement_comparison` (`latest_measurement_vs_target` for weight_loss/maintenance/weight_gain with a target, else `no_target_weight` / `not_a_measurement_goal` / `no_measurement`), `latest_measurement` (latest active measurement up to `to`), `difference_from_target_kg` (latest − target, signed, no direction judgement), `progress_percentage: null` with `progress_percentage_status: not_computable_goal_has_no_start_value` — no baseline is ever inferred (not the first measurement after Goal creation, not the earliest in the range or ever); a percent-to-goal needs a future, explicitly approved Goal baseline. `inactive_goal_count`. No smoothing, interpolation, prediction, estimated dates or body-composition inference.

**Authorization:** read — owner, full_management, view_only, pediatric_weight_management (every source table is readable by these scopes under existing RLS; nothing broadened, no service role); revoked guardians and unrelated Accounts `404`. Pediatric/child responses are the same factual read model — no success, deficit, compliance, growth or BMI-percentile interpretation.

**Day grouping limitation:** `timezone` decides measurement local dates and the `to` bound, but MealLogs stay on their stored `logged_date` (as in the Daily Tracker); it does not reassign them to other local dates.

**WeightMeasurement corrections (closure):** `POST /v1/profiles/{profile_id}/weight-measurements` with a `corrects_measurement_id` that another measurement already corrects returns `409 CONFLICT` ("correct the latest measurement in its correction chain"); no SQL or constraint name is exposed. Concurrent corrections of the same row: exactly one succeeds (database-enforced).

**Read-only:** the GET writes no snapshot, meal, plan, link, skip, goal, measurement, grocery, target or audit row (tested).

---

## 27. Phase 3 Layer 11A — Product & Barcode Intelligence Foundation (implemented)

Exact branded/manufacturer products, barcode identity and manufacturer-label nutrition, separate from generic Food (Master §16.1; Data Dictionary §39). Code: `api/src/domain/products/`. Rules: `product-nutrition-11a.1`, `barcode-normalization-11a.1`, engine `nutrition-calculation-5b.1`. All routes require authentication; there is no POST/PATCH/DELETE on any product entity and no barcode reassignment endpoint.

| Method & path | Purpose |
|---|---|
| `GET /v1/products?q=&market=&status=` | deterministic search (cursor pagination) |
| `GET /v1/products/{product_id}` | detail |
| `GET /v1/products/barcode/{code}?type=` | exact barcode lookup |
| `POST /v1/products/{product_id}/nutrition/calculate` | exact-Product nutrition |

**Barcode normalization.** Whitespace and hyphens are removed; any other non-digit is `invalid_characters`. 13 digits = EAN-13, 12 = UPC-A, 14 = GTIN-14; 8 digits need `type=ean_8|upc_e` (else `ambiguous_format` — never guessed). Canonical key = GTIN-14: EAN-13 → `0`+code, UPC-A → `00`+code (so a UPC-A and its EAN-13 form are one identity), UPC-E → expanded to UPC-A (GS1 rules; number system 0/1) → `00`+UPC-A, EAN-8 → `000000`+code. The GS1 mod-10 check digit is always validated (`invalid_check_digit`). Rejected as product identities: restricted-circulation/variable-measure/coupon ranges and a 12/13-digit code in the EAN-8 space (`restricted_circulation`, `reserved_range`). An invalid code is `400` with `details.reason`; a valid unknown or retired code is `404`. Lookup = exact canonical GTIN among **active** barcodes; the response is `{ match { submitted_digits, submitted_type, canonical_gtin, barcode_id, stored_barcode_type, stored_submitted_code, match: exact_canonical_gtin, rules_version }, product }`. Each stored barcode keeps its submitted representation (`barcode_type` + `submitted_code`, e.g. the 8-digit UPC-E) as provenance; identity is the canonical GTIN only.

**Search.** `q` is NFKC/whitespace/case-normalized and matched against brand, product name, variant and their combination: `exact` > `prefix` > `contains` (no fuzzy/semantic matching), then brand, product name, variant, market, id. Optional `market` (ISO alpha-2) and `status` filters. Each result: identity, `display_name`, `market`, `package`, `status`, `generic_food_id`, `active_barcodes`, `match.kind`.

**Detail DTO.** Identity (brand, product, variant, manufacturer, market), `package { quantity, unit }`, `status`, `generic_food { id, canonical_name, relationship: generic_category_only }`, `source`, `provenance_reference`, `barcodes[]` (gtin, type, submitted_code, status, retired_at, source), `current_label { id, version_number, status, nutrition_source, authority, provenance_reference, effective_from, published_at, nutrients[] (nutrient_key, unit, amount, is_zero, basis, source, authority), servings[], completeness { nutrients_on_label, vocabulary_size, missing_nutrient_keys } }`, `label_versions[]` (newest first, superseded kept). No account or ingestion-security metadata.

**Nutrition calculation.** Body `{ quantity, unit | product_serving_id, label_version_id? }` (default: the current label; a superseded version stays calculable; a serving must belong to that version). The Product's label nutrients and servings are passed to the Layer 5B engine — no second engine, no Food data: each nutrient is read at its explicit basis, converted with Layer 5A (mass ↔ volume only through a label serving; **no density is borrowed from the generic Food** → `basis_unreconcilable` / `density_unavailable`), scaled exactly, rounded once (6 dp). Response: `nutrition_scope: exact_product`, `generic_food_fallback: none`, `label_version`, `label_status` (`authoritative_label` | `non_authoritative_label` | `no_label_version`), `normalized_quantity`, `nutrients[]` (5B statuses; `source { product_nutrient_id, source: manufacturer_label, authority: exact_product, basis… }`), `coverage_summary`, `summary`. Missing label nutrients are `no_data` (never Food values); a label 0 is a known zero; a `third_party_product_database` label gives `not_authoritative` with the excluded value listed; a Product without a label gives all `no_data`. Energy is the stored label kcal value — no 4/4/9, no kJ conversion.

**Authority (identity-scoped).** Food scope: `trusted_database` authoritative; Product scope: `manufacturer_label` authoritative. §15 rule 5 (`ambiguous_nutrient_source`) now applies only to legacy Food rows that predate `food_nutrient_generic_reference_source`.

**Security.** SELECT-only RLS for `authenticated` on all five tables (no INSERT/UPDATE/DELETE grant or policy); `publish_product_label_version()` is not executable by clients; unauthenticated requests are `401`; any authenticated Account reads the global reference data.

**Extension points (not built).** *Product meal logging:* implemented in Layer 11B (§28). *Retailer:* RetailerProduct ↔ Retailer (SKU, price, availability, cart) reference Product and never add fields to it. **Deferred:** camera scanning, external barcode providers, user-created products or label entry (needs an ownership/review model), product density, kJ labels, admin reassignment workflow, database-pushed search.

## 28. Phase 3 Layer 11B — Product & Barcode Meal Logging (implemented)

Actual consumption of an exact commercial Product through the **existing** Layer 7A endpoints (§18) — no second consumption history. Code: `api/src/domain/meals/meal.product.ts` (+ `meal.service.ts`, `meal.snapshot.ts`, `meal.dto.ts`); migration `20261011120000_product_meal_logging.sql`. Snapshot version `meal-item-snapshot-11b.1` (Food/Recipe items keep `meal-item-snapshot-7a.1`); calculation `nutrition-calculation-5b.1` via `product-nutrition-11a.1`.

**Item input** (on `POST /meals`, `POST /meals/{id}/items`, `POST …/items/{id}/correct`): `{ type: "product", product_id | barcode (+ barcode_type for 8-digit codes), quantity, unit | product_serving_id, label_version_id?, consumed_at? }`. Exactly one of `product_id`/`barcode` and one of `unit`/`product_serving_id`. With `product_serving_id`, `quantity` is the serving count (fractional allowed); with `unit`, an amount (g, ml, …). There is no package input: one serving is the label serving, never the package (a future "whole package" input must be explicit). No request schema declares nutrition, snapshot, calculation version or `product_label_version_id` — such fields are stripped (unknown-field policy) and the server computes everything.

**Chain.** `barcode` → Layer 11A normalization → canonical GTIN → **active** Barcode → Product → exact ProductLabelVersion (below) → ProductServing of **that** label (a serving of another Product or another label version → `400`) → Layer 11A product calculation (Layer 5B engine, label values at their explicit basis; no Food nutrition, serving or density — mass/volume mismatch stays `basis_unreconcilable`) → snapshot. The MealItem stores `product_id` + `product_label_version_id` (+ `product_serving_id`, + `logged_via_barcode_id` as provenance). History never re-runs a barcode lookup.

**Label-version selection (approved G1/G2; deterministic).** A label is *in effect* at consumption C when published (`created_at`) by C and its `effective_from` (if set) is on or before C's local date. (1) The current label is used automatically when it was in effect at C, or when the Product has only ever had one label (`label_version_selection: current_label`). (2) Otherwise the applicable label is ambiguous — typically a backdated log after a newer label appeared — and the server never guesses or silently uses today's label: `409 CONFLICT`, `details.reason: label_version_confirmation_required`, `details.items[] { path, product_id, consumed_at, consumed_local_date, current_label_version_id, suggested_label_version_id (newest candidate in effect at C, or null — a hint, never applied), candidates[] (label summary, servings[], nutrition_for_input) }`. Candidates are the labels not already *replaced* before C (a newer label in effect by C). The client resubmits with `label_version_id` from the candidates (`user_confirmed_backdated`). (3) `label_version_id` is refused (`400`) when the current label applies (naming the current label is accepted), so ordinary logging cannot pick an old label. (4) A correction that keeps the same Product reuses the original's exact label (`correction_original_label`) — a later label never changes the basis of a correction to historical consumption; a correction to another Product selects that Product's label by (1)–(3). The database independently refuses a label that was already replaced before `consumed_at` unless the row is a correction keeping its original's label (`meal_item_product_label_applicable`), so a direct RPC call cannot store an old label either.

**Barcodes.** Invalid → `400` with `details.reason` (Layer 11A reasons). Valid but unknown **or retired** → `404` (Layer 11A lookup rule — a retired barcode never starts new logging; the database also refuses a retired barcode as provenance, `meal_item_barcode_active`). Items already logged through a barcode keep Product, label, snapshot and provenance after its retirement. A Product without any label version → `409` `product_has_no_label_version`.

**Snapshot** (`source.type = product`): `product_id`, brand/product/variant/market (as recorded), `package` (informational), `label_version { id, version_number, nutrition_source, authority, effective_from, published_at }`, `label_version_selection`, `quantity`, `unit`, `serving { product_serving_id, description, canonical_quantity, canonical_unit, source } | null`, `barcode { barcode_id, canonical_gtin, submitted_digits, submitted_type, rules_version } | null`, `product_nutrition_version`, `generic_food_fallback: none`; `nutrients[]` with exact values and coverage (a label 0 is a known zero; a nutrient the label does not state is `unavailable` / `no_data`; a third-party label is `not_authoritative` with no value); `provenance` = the full Layer 11A calculation (normalized quantity, conversion steps, `product_nutrient_id` + basis per nutrient). Immutable once consumed (7A trigger).

**DTO.** Item `source_type: product`, `food: null`, `recipe: null`, `product { product_id, brand_name, product_name, variant_name, market, product_label_version_id, label_version_number, label_authority, label_version_selection, logged_via_barcode { canonical_gtin } | null }`, `amount { quantity, unit, product_serving_id, serving_description }`, plus the 7A fields. No ingestion or account metadata.

**Corrections** use §18 unchanged; the source may change (Food ↔ Product, Product A → B, as Food → Recipe already could). **Daily Tracker / Progress** read the snapshots only (no Product arithmetic); a later label, display edit or barcode retirement changes no past day. **Plan fulfillment (8B)**: a Product actual can be linked to a planned Food/Recipe item only as `substitution` (existing database rule); its `actual_amounts` entry carries `product_id`, `product_label_version_id`, `product_serving_id`. **Authorization**: unchanged meal RLS (§18); Product tables stay SELECT-only.

**Extension points (not built).** *Product meal planning:* PlannedMealItem could reference Product + label version the same way; label selection at plan time and at consumption would need its own policy. *Grocery:* Product/RetailerProduct shopping stays future work; logging never touches grocery state.

## 29. Phase 3 Layer 11C — Platform Administration & Integrations (implemented)

Backend foundation for a future Admin UI (first real adapters: §30, Layer 11D). Code: `api/src/domain/integrations/` (`integration.model.ts` vocabulary/failure/retry, `adapters.ts` family contracts + registry, `secrets.ts`, `routing.ts`, `integration.service.ts`, `integration.routes.ts`). Migration `20261012120000_platform_admin_integrations.sql`.

**Authorization.** Every route requires authentication and **platform_admin** (`is_platform_admin()`; `403` otherwise, `401` unauthenticated). Profile scopes never qualify; platform_admin never opens Profile routes (they stay `404`). RLS on the registry tables enforces the same rule.

| Method & path | Purpose |
|---|---|
| `GET /v1/admin/integrations` | list: `deployment_environment`, `items[]` |
| `POST /v1/admin/integrations` | register `{ provider_key, display_name, provider_family, connection_model, credential_model, environment?, wearable_provider?, capabilities[] }` (201) |
| `GET /v1/admin/integrations/capabilities` | family → capability vocabulary |
| `GET /v1/admin/integrations/routing?family=&capability=` | the routing plan the application would use |
| `GET /v1/admin/integrations/{provider_key}` | detail (+ `user_connections` aggregate) |
| `PATCH /v1/admin/integrations/{provider_key}` | any of `display_name`, `enabled`, `environment`, `configuration`, `secret_reference` (`env:NAME` or null), `capabilities[{ capability, enabled?, priority? }]` — atomic |
| `POST /v1/admin/integrations/{provider_key}/test` | run the adapter's connection probe; record health |
| `GET /v1/admin/integrations/{provider_key}/health` | enabled, credential configured, health |
| `GET /v1/admin/integrations/{provider_key}/audit` | AuditEvent history (newest first, ≤ 500) |

**Provider DTO.** `provider_key, display_name, provider_family, connection_model, credential_model, enabled, environment, deployment_environment, capabilities[{ capability, enabled, priority, supported_by_adapter }], credential { required, attached, configured }, adapter { available, test_connection_supported }, configuration, wearable_provider, health { status, failure_code, checked_at, last_successful_check_at }, created_at, updated_at`. **No response ever contains a secret value.** Since Layer 11D the reference name is write-only too: it must equal the reference the adapter declares (`400 secret_reference_not_declared_by_adapter`), and an adapter that needs a credential but declares none cannot be enabled (blocker `adapter_declares_no_credential`).

**Validation.** Configuration is validated by the provider's adapter schema (strict; unknown or cross-provider keys → `400 invalid_configuration`); a provider without an adapter has no schema (`400 no_configuration_schema`); keys that look like credentials are refused (`400 secret_in_configuration`). Capabilities must belong to the provider's family and, when an adapter exists, be supported by it (`capability_not_supported_by_adapter`). **Enabling** (`409 provider_not_ready`, `details.blockers`) requires a registered adapter of the same family, valid configuration, a configured credential when the model needs one, and at least one enabled supported capability; identity providers cannot be enabled (Supabase Auth). The seeded providers therefore stay disabled until their adapters exist.

**Routing** (`ProviderRouter`). For a family + capability: internal sources first (code-registered; today `internal_product_catalog` for product_data product_search/barcode_lookup/nutrition_lookup), then enabled providers with the capability enabled, by priority then provider_key. A provider is routed only if its adapter is registered, of the same family, declares the capability and its stored configuration passes the schema; otherwise it is listed in `excluded[]` with a reason. An undefined family/capability pair routes to nothing. Ordinary server code uses the same router via `enabled_provider_routes()`; no provider name appears in routing code.

**Health, failures, retries.** `POST …/test` runs the adapter's `testConnection` with the resolved secret and the configured timeout (`request_timeout_ms`, default 5 s, max 30 s). Result `{ result: succeeded | failed, failure { code, retryable, retry_after_seconds } | null, enabled, credential_configured, health }`. Any non-`IntegrationFailure` error becomes `provider_unavailable` with no message; raw provider payloads never reach responses or logs. Health: success → `healthy` (+ `last_successful_check_at`); `authentication_failed` / `rate_limited` → same-named state; `timeout` / `provider_unavailable` → `unavailable`; `invalid_provider_response` / `capability_not_supported` → `degraded`. Retryable: `rate_limited`, `timeout`, `provider_unavailable`; never `authentication_failed`, `invalid_provider_response`, `capability_not_supported`. No automatic retry loop or continuous monitoring in this layer. `409` reasons: `adapter_not_available`, `test_not_supported`, `no_server_connection` (device-native/identity), `credential_not_configured`, `invalid_configuration`.

**Adapter contracts** (family-specific; operations optional, one per capability): *ProductDataProvider* `searchFoods`, `searchProducts`, `lookupBarcode(gtin)`, `fetchNutrition` (Layer 11D: all return `ExternalProductCandidate`s, §30); *WearableProvider* `connect`, `refreshAuthorization`, `disconnect`, `syncActivity|Workout|Sleep|Recovery` (on an existing WearableConnection); *CommerceProvider* `searchProducts`, `getPrice`, `getAvailability`, `createShoppingList`, `createBasket`, `checkout`, `getOrderStatus`; *DeviceHealthProvider* — no server operations: `execution: device_native`, native framework and OS permissions per capability; *identity* — none (Supabase Auth). Registration fails if a declared capability lacks its operation or belongs to another family. Results are candidates, never written to core tables here.

**Deferred.** Real adapters (FatSecret and Open Food Facts landed in Layer 11D; USDA, WHOOP, Apple Health, Health Connect, Instacart, retailers), Admin UI, user OAuth token storage for wearable connections, Supabase Vault (or another store) as a secret resolver, continuous health monitoring and retry execution, a support/privacy workflow for looking at a user's data.

## 30. Phase 3 Layer 11D — External Product Data Providers (implemented)

FatSecret and Open Food Facts `product_data` adapters on the Layer 11C framework. Code: `api/src/domain/integrations/{productData.ts, execution.ts, providers/fatsecret.ts, providers/openFoodFacts.ts, providers/shared.ts}` and `api/src/domain/externalProducts/`. Migration `20261013120000_external_product_providers.sql`. Every route requires authentication (any Account; no Profile scope involved) and is read-only.

| Method & path | Purpose |
|---|---|
| `GET /v1/products/barcode/{code}/lookup?type=&mode=first\|all` | internal-first barcode lookup with external candidates as fallback |
| `GET /v1/external-products/search?q=&limit=&mode=` | provider-backed text search (`product_search` capability) — external candidates only, never mixed into `GET /v1/products` |
| `GET /v1/external-products/{provider_key}/{external_id}` | one provider's full candidate (servings + nutrition; `nutrition_lookup`) |

`GET /v1/products/barcode/{code}` (Layer 11A) is unchanged: internal only, `404` when unknown, never calls a provider.

**Barcode lookup.** Invalid codes → `400` before any lookup (Layer 11A rules; 8-digit codes need `type`). Response `{ submitted { rules_version, digits, barcode_type, canonical_gtin }, source, match, product, candidates[], preferred_candidate, disagreements[], external_lookup, next_step }`:
- `source: internal` — an active internal Barcode exists: `match` + `product` exactly as Layer 11A; no provider is called.
- `source: external_candidate` — `candidates[]` (priority order), `preferred_candidate` (highest priority), `next_step: confirmation_required_before_use`.
- `source: none` — nothing found; `external_lookup.status` says why.
`external_lookup` = `{ status: found | not_found | temporarily_unavailable | not_configured, providers_answered[], complete }` (`complete` false when a provider failed). No per-provider failure codes or health reach consumers. `mode=first` (default) stops at the first provider with an answer; `mode=all` asks every routed provider sequentially and returns provider-distinct, **unmerged** candidates plus `disagreements[{ field, values[{ provider_key, value }] }]`. Lookups never create Product, ProductLabelVersion, ProductNutrient, ProductServing, Barcode or Food rows.

**Candidate endpoint.** `404` when the provider is not enabled for `nutrition_lookup` or has no such id; `503 SERVICE_UNAVAILABLE` (no details) when it could not answer. `SERVICE_UNAVAILABLE` (HTTP 503) is a new error code of the common envelope (§6).

**ExternalProductCandidate** (`contract_version: external-product-candidate-11d.1`): `status: unconfirmed_external_candidate`, `loggable: false`, `provider_key`, `external_product_id`, `retrieved_at`, `barcode { canonical_gtin, provider_code } | null`, `brand_name`, `product_name` (null if the provider states none), `variant_name`, `markets[]`, `package { quantity, unit, text } | null`, `servings[{ external_serving_id, description, metric_quantity, metric_unit, number_of_units, measurement_description, is_default }]`, `nutrition[{ basis { kind: per_serving|per_100, … }, nutrients[{ nutrient_key, amount, unit, status: reported|known_zero, provider_field, provider_amount, provider_unit }], unmapped[{ provider_field, amount, unit, reason }], missing_core[] }]`, `nutrient_mapping_status: core_complete|partial|none|not_retrieved`, `ingredients_text`, `provenance { source_type: external_provider, provider_key, provider_classification: commercial_nutrition_database|community_product_database, authority: external_candidate, provider_record_url, attribution { required, text, link, licence } }`, `completeness { identity, barcode, package, servings, nutrition, ingredients }`, `warnings[]`, `unresolved_fields[]`, `storage { indefinitely_storable, temporary_cache_max_seconds, raw_response_retained: false, persisted: false }`, `freshness { served_from_cache, cache_expires_at }`. Amounts are exact decimal strings. Missing provider data stays null/absent — never fabricated. Candidates are refused by meal logging (Layer 11B requires a canonical `product_id`).

**Providers.**
- *FatSecret* — OAuth 2.0 client credentials (`https://oauth.fatsecret.com/connect/token`, HTTP Basic client auth, scopes from configuration). Token held in API memory only, reused until 60 s before expiry, fetched single-flight, dropped and re-fetched once on "invalid token"/HTTP 401. Endpoints: `food/barcode/find-by-id/v1` (GTIN-13 request form derived from the canonical GTIN; packaging-level GTIN-14 → not found), `food/v4`, `foods/search/v1` (search candidates are `not_retrieved`; nutrition via the candidate endpoint). Error codes: 106/211 → not found; 13 → token refresh; 14 → `capability_not_supported`; 2–9, 21 → `authentication_failed`; 11, 12 → `rate_limited`; 24 → `timeout`; 1, 20, 23 → `provider_unavailable`; other → `invalid_provider_response`. Capabilities: product_search, barcode_lookup, nutrition_lookup. Test connection: token + a one-result search.
- *Open Food Facts* — read API v2 (`/api/v2/product/{code}`, field-limited), no credential; `User-Agent: {app_name}/{app_version} ({contact})`, the contact being the private setting `OPEN_FOOD_FACTS_CONTACT_EMAIL` from the API environment (migration 48; never configuration, and admin DTOs show only `private_settings: [{ name, configured }]`); sandbox uses the public staging host. A local budget (≤ 15 product reads/min per API process) refuses excess calls as `rate_limited` before contacting the provider. Search is **not** implemented (10 searches/min/IP is unsafe for consumer traffic). Capabilities: barcode_lookup, nutrition_lookup. Test connection: one product read.

**Execution policy** (`ProviderExecutor`). Sequential in routing order; each call bounded by `request_timeout_ms` (abort signal + hard timeout). `not_found` → next provider. `timeout`/`provider_unavailable` → retried at most `max_retries` (0–1) times, then next. `rate_limited` → no immediate retry; provider skipped for Retry-After (default 60 s). `authentication_failed`, `capability_not_supported` → provider skipped for 5 min. `invalid_provider_response` (including a candidate that is not the route's own) → discarded, next. Cooldowns are per API process; admin health is recorded by the admin test only. Logs: `integration_call` with provider_key, family, capability, outcome, duration_ms, retries, request_id — never queries, payloads, tokens or secrets.

**Cache.** In-memory, per adapter, ≤ 2000 entries, normalized candidates (and not-found answers) only; key = provider + operation + identifier/query + locale/environment; TTL = `cache_ttl_seconds` capped by the provider policy (both 24 h); expired entries are never served; a cached answer keeps its original `retrieved_at` and reports `freshness.served_from_cache`.

**Testing.** The automated suite uses deterministic HTTP fixtures (`tests/helpers/providerFixtures.ts`); it is mock-verified behaviour, not live-provider verification.

## 31. Phase 4 Layer 12B.2a — Trusted Branded Product Label Entry

**No API change.** Products published by the operator label-entry command (`40_Development_Environment.md` §12) are served by the existing Layer 11A/11B endpoints, unchanged:
- `GET /v1/products/barcode/{code}` and `/lookup`: internal-first, so a published Product wins over any provider candidate;
- `GET /v1/products/{id}`;
- `POST /v1/products/{id}/nutrition/calculate`;
- Product meal items.

No consumer or admin product-writing endpoint exists. The Admin Product API is Layer 12B.2b, not yet approved.

## 32. Phase 4 Layer 12B.3 — Label Nutrient Vocabulary

**No endpoint or contract change.** The generic nutrient lists include the four new identities, as rows in the existing shape:
- `GET /v1/nutrients`;
- each item's and aggregate's `nutrients[]` in nutrition, product, meal and Daily Tracker responses.

The identities are `available_carbohydrate`, `total_sugars`, `added_sugars` and `saturated_fat`.

The five-field `summary` is unchanged:
- `carbohydrate_g` is still total carbohydrate;
- a Product whose label states only available carbohydrate reports `carbohydrate_g` as unavailable (`no_data`) and its `available_carbohydrate` separately;
- a day mixing both kinds of label reports `carbohydrate_g` as `partial`.

Target writes accept the four keys (and their `<key>_g` aliases) as field names; no target is created automatically.

## 33. Phase 4 Layer 13A — Website Recipe Import (implemented)

Builds on §17 (Recipe Book) and the Layer 1 import entities (`UrlSource`, `ImportJob`, `RawContent`, `AiExtraction`; `29_Data_Model.md` §7). `08_URL_Content_Ingestion.md` is **not available in the repository**; this layer implements only deterministic website import and defers everything that document would own (social platforms, AI reading of free text, scheduled rechecks, retention windows). Migration: `20261101120000_recipe_url_import.sql`. Code: `api/src/domain/recipeImports/`.

| Method | Path | Notes |
|---|---|---|
| POST | `/v1/profiles/{profile_id}/recipe-imports` | `{ url, idempotency_key? }`. 201 with the import; 200 for a repeated `idempotency_key` (no second fetch); 409 for a key reused with another link. A page that could not be imported is still 201, with `status` `permanently_failed`/`retryable_failed` and an `error_code`. |
| GET | `/v1/profiles/{profile_id}/recipe-imports/{import_id}` | The import, its extraction summary and `draft`. |
| POST | `/v1/profiles/{profile_id}/recipe-imports/{import_id}/save` | Body = recipe create (§17). 201 with the recipe detail; 409 `existing_recipe_id` when the Profile already has a recipe from this source; 409 when the import is not `needs_confirmation`. |

Rules:
1. *Authorization.* Start/read/save need `full_management` (as recipe create). Reads are further limited to the requesting Account (`import_job_select_own`). Another Account never sees an import (404).
2. *Sources.* Only `web` links are fetched. Instagram, TikTok and YouTube links are refused with 400 (`unsupported_provider`) before anything is recorded. Only http/https, default ports, no credentials, public DNS names; IP literals and internal names are refused (`host_not_allowed`).
3. *Fetching (SSRF).* DNS is resolved by the API and every answer is checked against private, loopback, link-local (cloud metadata), CGNAT, multicast and reserved ranges, IPv4 and IPv6; the connection is pinned to the checked address. Redirects (max 5) are re-validated per hop. 10 s total timeout, 3 MB decoded body cap, HTML only, no cookies.
4. *Extraction.* Deterministic: the page's schema.org `Recipe` JSON-LD (`extraction_method = schema_org_json_ld`, `model_version = recipe-json-ld-v1`). Pages without it fail with `no_recipe_found`. Nothing is invented: unstated fields stay empty and every ingredient keeps its published line.
5. *Amounts.* Filled only when certain: a uniquely resolved registry unit gives quantity + unit; no unit word gives a count; ambiguous measures (cup, tbsp, tsp, fl oz, pint …) give neither (`note: ambiguous_unit`), as do ranges. No Food is matched automatically; every ingredient is saved `unmatched` unless the user picks a Food when reviewing.
6. *Records.* `UrlSource` is upserted by canonical URL (fragment, tracking parameters, default port and trailing slash removed; other parameters sorted). Each request is a new `ImportJob` (`initial_import`, then `manual_reimport` for the same Profile). `RawContent` keeps only the page's Recipe node (`content_type = json`, `storage_reference = inline:content_excerpt`, ≤ 1 MB), never the page. `AiExtraction` keeps the draft (`source = url_import`). Writes go through narrow SECURITY DEFINER functions acting only on the caller's own job; no service-role key.
7. *Saving and provenance.* `save_url_import_recipe()` marks the job `succeeded` and writes version 1 with `origin_import_job_id`, `origin_url_source_id`, `origin_ai_extraction_id`, in one transaction. Later versions carry the origin forward. A trigger now refuses any recipe version whose origin is not an import of the same Profile with an extraction (previously a client could insert any origin ids).
8. *Synchronous.* The import runs inside the POST request; job state is durable so a worker can take over without a contract change. A job interrupted mid-request stays `processing`.

### 33.1 Layer 13A.1 — Nutrition of imported recipes

1. *Food suggestions.* At import, each ingredient line gets at most one suggested Food: the line without amount, unit, parentheticals, preparation words and anything after the first comma is searched with `search_foods()` as the caller (full term, then singular, then the last word at 0.75 weight). `draft.ingredients[].suggestion = { food_id, name, match_kind, confidence, term }`; confidence is 0.8 exact / 0.6 prefix / 0.45 contains (×0.7 for an AI-matched alias). Method `search_foods_term_v1` is recorded in the extraction payload.
2. *Never counted unconfirmed.* Import save accepts `ingredients[].suggested_food_id` (+ `suggestion_confidence`), stored as `match_status = needs_confirmation` with that confidence; the engine reports it `food_needs_confirmation` and leaves totals partial. A `food_id` (the user's confirmation) always wins. Plain recipe create/PATCH strip `suggested_food_id`.
3. *Stated nutrition.* The page's schema.org `nutrition` is kept as `draft.source_nutrition = { basis: 'per_serving', serving_size, values: [{ field, text, amount, unit }] }` using schema.org property names; text as written, number/unit read without conversion. It is never used in calculations.
4. *Recipe detail.* `GET …/recipes/{id}` adds `imported_source = { url, provider, stated_nutrition }` for a version with an import origin, readable by the Account that ran the import (RLS); otherwise null.
5. *Per-ingredient nutrition* was already returned by `GET …/recipes/{id}/nutrition` (`ingredients[].calculation`: summary + every nutrient with its source); the app now displays it.

### 33.2 Layer 13B — Ingredient-based nutrition (matching, amounts, preview)

1. *Matching* (`recipeImports/foodMatch.ts`). Each line's candidates are gathered with `search_foods()` (the term, its food words, each word; up to 5 searches, 25 rows each) and ranked by the line, not by search order: every food word must be in the Food's name; the Food's head noun must be named by the line ("flour" never picks tortillas, "egg" never the yolk); the preparation state must agree (`raw` / `cooked` / `dried` / `canned` / `frozen`; a line naming none is read as bought, recorded as `state_assumed`); unrequested qualifiers cost a little, generic USDA words nothing. `suggestion` gains `auto`, `reasons[]` (`state_assumed`, `state_mismatch`, `partial_name`, `ambiguous`, `unvalidated_alias`, `optional_line`), `state = { line, food }`, `amount` and `alternatives[]` (up to 3, each with its own `amount`). `auto` = score ≥ 0.85, a ≥ 0.1 lead over the next Food and no reason other than `state_assumed`. Scores below 0.5 give no suggestion. Method `ranked_food_match_v2`.
2. *Amounts* (`recipeImports/ingredientAmount.ts`), from the chosen Food's own servings (USDA portions): masses as written; metric volumes exactly through a volume serving; cup/tbsp/tsp/fl oz through the matching serving as **US** measures (`us_measure`), scaled from another volume serving when needed (`measure_converted`); counts through the named measure or size ("3 cloves", "1 large"), else medium (large for eggs) when several sizes exist (`size_assumed`); "1 (14 oz) can" uses the stated size. Ranges, "to taste" and measures the Food has no serving for get no amount. `amount = { quantity, unit? | serving_id + serving_description, grams, method, assumptions[] }`.
3. *Counting rule (unchanged server-side).* A suggestion saved as `suggested_food_id` is still `needs_confirmation` and not counted. The review form pre-links `auto` lines that have an amount (sent as `food_id` + amount, i.e. confirmed by saving the reviewed form) and labels them "Matched automatically … Check before saving"; other suggestions need Confirm.
4. *Preview.* `POST /v1/profiles/{id}/recipes/nutrition-preview` with `{ servings?, ingredients }` (the recipe ingredient body) returns the recipe nutrition DTO (`whole_recipe`, `per_serving`, `ingredients[]` with `ingredient_id` = position) computed by the same path as a saved version; nothing is stored. Read scopes. The form calls it after every change (400 ms settle).
5. *USDA nutrients.* `total_sugars` (FDC 2000 / SR 269) and `saturated_fat` (FDC 1258 / SR 606) are mapped as *supplemental*: not part of a record's content hash, and added to already-ingested, unchanged records without updating any existing row (`supplemented[]` in the run result). New manifest `recipe-staples-2026-11.manifest.json` (54 SR Legacy staples: salt, flour, spices, baking agents, water, vinegars, herbs …).

## 34. Privacy P2 — Profile deletion (built 2026-12-06, migration awaiting owner approval for DEV)

`DELETE /v1/profiles/{profile_id}` with body `{ "confirm": "DELETE" }` (strict) hard-deletes one Profile and everything recorded on it through `delete_my_profile(p_profile_id)` (`supabase/migrations/20261206120000_privacy_profile_deletion.sql`, `33_Security_and_Privacy.md` §4). `204` on success.

- Only the Account that **owns** the Profile (`profile.account_id`) may delete it; for a child Profile that Account is the guardian of record, verified by the same step-up sign-in. Guardian grants of any scope are not ownership.
- `403 FORBIDDEN` `details.reason = "reauthentication_required"` — no sign-in in the last 5 minutes (checked first). `403 FORBIDDEN` (no reason) — the caller can see the Profile through a guardian grant but does not own it. `404 NOT_FOUND` — no access at all, or no such Profile (non-disclosing, §12). `409 CONFLICT` `details.reason = "profile_has_shared_records"` — another Profile's or Account's history uses a record of this Profile (e.g. a variant of its recipe); nothing is changed. `422 UNPROCESSABLE` `details.reason = "use_account_deletion"` — the Account's last adult Profile; use `DELETE /v1/account`.
- `UNPROCESSABLE` (HTTP 422) is a new error code of the common envelope (§6, §12).
- Deleted: every profile-scoped row (same table list as account deletion), all guardian grants on a child (active and revoked), recipes authored under the Profile, import jobs requested under it (raw content cascades). Kept: account-level rows, existing audit rows (unchanged); one `audit_event` row `profile_deleted` is added (payload `{ profile_kind }` only).

## 35. Add a profile (built 2026-12-07; migration 20261207120000 approved by db-reviewer, not yet on DEV)

`POST /v1/profiles` creates one adult or child Profile owned by the caller's Account through `create_my_profile(p_display_name, p_is_child, p_date_of_birth, p_guardian_consent, p_guardian_consent_version)` (the 5-argument function added by `supabase/migrations/20261226120000_guardian_consent_text_version.sql`; the original 4-argument function from `20261207120000_create_my_profile.sql` remains and delegates with a NULL version, so it can no longer create a child; SECURITY DEFINER, called with the caller's own token). `201` with the standard Profile DTO (§12; the same shape as a `GET /v1/profiles` item: `id, account_id, display_name, is_child, date_of_birth, created_at, access_scope`; `access_scope` is `full_management`).

- Body (strict: unknown fields such as `account_id`, `is_child`, a scope or `consented_at` are a 400, not stripped): `{ "kind": "adult" | "child", "display_name": string (trimmed, 1–200), "date_of_birth"?: "YYYY-MM-DD" | null, "guardian_consent"?: true, "guardian_consent_version"?: "YYYY-MM-DD" }`.
  - child: `date_of_birth` required; `guardian_consent` must be `true`; `guardian_consent_version` required (D-022, 2026-12-26): the version of the consent text the app showed and the guardian accepted. It must be on the server's allow-list `GUARDIAN_CONSENT_VERSIONS` (`api/src/domain/account/account.schemas.ts`, next to `REQUIRED_CONSENTS`; currently `["2026-12-07"]`, the last entry is the current text). Any other value, including a well-formed but unknown or impossible date (e.g. `2026-13-45`) and a non-string, is `400 invalid_guardian_consent_version` with `details.current_version` (the current text's version; the sent value is not echoed). A new consent text adds its date to the list in the same change that ships the text. The database checks only the format (PR #14 security review M1/L1). Stored on the guardian grant (`guardian_authorization.consent_text_version`, immutable; migration 20261226120000, through `create_my_profile(…, p_guardian_consent_version)`). Grants from before 2026-12-26 have no version (NULL).
  - adult: `date_of_birth` optional; `guardian_consent` and `guardian_consent_version` must be absent.
- Rules (database, one transaction): a child is under 18 on the creation date (UTC); an adult's date of birth, if given, makes them 18 or over; creating a child needs a sign-in in the last 5 minutes; at most 10 Profiles per Account. A child also gets the caller's `full_management` guardian grant (`consented_at = now()`) and a child extension with the pediatric workflow off. One `audit_event` row `profile_created` (payload `{ profile_kind }` only).
- Errors (`error.details.reason` carries the code):

| Status | Code | reason | When |
|---|---|---|---|
| 400 | VALIDATION_ERROR | `invalid_idempotency_key` | `Idempotency-Key` header present but not 1–255 characters of `A-Z a-z 0-9 _ -` (D-018); the value is not echoed |
| 400 | VALIDATION_ERROR | `invalid_date_of_birth` | `date_of_birth` is `YYYY-MM-DD` but not a real calendar date (e.g. `2023-02-30`, `2023-04-31`, year `0000`); request schema, and the database's 22008/22007 as a second line (D-014). Same on `PATCH /v1/profiles/{profile_id}` |
| 400 | VALIDATION_ERROR | `date_of_birth_required`, `guardian_consent_required`, `guardian_consent_version_required`, `invalid_guardian_consent_version`, `guardian_consent_not_applicable`, `date_of_birth_in_future`, `invalid_display_name`, `invalid_profile_kind` | request schema (also lists `details.issues`) or the database's 22023. `invalid_guardian_consent_version` also carries `details.current_version` (e.g. `"2026-12-07"`) |
| 401 | UNAUTHENTICATED | — | no or invalid token (database 42501) |
| 403 | FORBIDDEN | `reauthentication_required` | child without a recent sign-in (P0401); same shape as the delete endpoints |
| 409 | CONFLICT | `idempotency_key_reused` | same `Idempotency-Key` with a different body |
| 409 | CONFLICT | `idempotency_request_in_progress` | same key while the first request is still running |
| 409 | CONFLICT | `idempotency_resource_gone` | same key and body, but the Profile that request created no longer exists or is no longer visible to the caller (e.g. deleted); none of its data is returned (D-018) |
| 409 | CONFLICT | `account_not_provisioned` | the caller has no Account row (database 23503); no database detail is returned |
| 422 | UNPROCESSABLE | `child_age_out_of_range`, `adult_age_out_of_range`, `profile_limit_reached` | database P0422 |

- Idempotency (§12): optional `Idempotency-Key` header, scoped per (Account, route, key); format 1–255 characters of `[A-Za-z0-9_-]` (the app's `profile-<base36 time>-<random>` fits). Only a 2xx result is remembered, and only as `{ request fingerprint, status, profile id }` — never the response body or any personal data (D-018). A replay with the same key and body re-reads that Profile through the caller's RLS-scoped `GET` path and returns the original status with the Profile **as it is now**; if it no longer exists (deleted, 00_Master/33 §4) the replay is `409 CONFLICT` `idempotency_resource_gone` (409 rather than 404 so it stays in the idempotency reason family and is not confused with a wrong path). A refused request (4xx) is not stored, so the same key may be retried after, for example, signing in again. The store is in memory (one API instance on DEV), bounded by a 24-hour TTL and a 10,000-entry least-recently-used cap; a forgotten key behaves like a new request. A multi-instance deployment needs a shared store.
- Logs: request id, path and status only; never the name or the date of birth.

**`PATCH /v1/profiles/{profile_id}` date-of-birth rules (D-013, same day):** a change to `date_of_birth` follows the create rules. Child: `null` → 400 `date_of_birth_required`; 18 or over today → 422 `child_age_out_of_range`. Adult: `null` allowed; under 18 → 422 `adult_age_out_of_range`. Any future date → 400 `date_of_birth_in_future`. Checked in the API after the scope check (the database trigger from 20261207130000, D-017, enforces the same rules for direct writes). An **unchanged** `date_of_birth` (equal to the stored value) is not re-checked and not written (db-review 20261207130000 finding 2, D-021, 2026-12-26), so a child Profile whose holder has turned 18 stays editable when the app repeats the stored date; the CHECK `profile_child_requires_dob` violation is also mapped to 400 as a second line.

**Validation reasons (all endpoints):** when a request-schema issue carries a stable reason code, the 400 `details` adds `reason` next to `issues` (additive; no existing body changes).
