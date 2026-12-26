#!/usr/bin/env node
// Live verification sweep against DEV (roadmap item 4).
//
//   website import (13A) -> ingredient nutrition (13B) -> meal plan (12E)
//   -> grocery list and shopping view (12F)
//
// Runs only from GitHub Actions (.github/workflows/live-check.yml), on
// request. It signs in to ONE dedicated, already email-confirmed DEV test
// account whose credentials come only from the `live-check` environment
// secrets LIVE_CHECK_EMAIL / LIVE_CHECK_PASSWORD. It never signs up and never
// deletes the account (security audit 2026-12-26: DEV email confirmation
// stays on). When a secret is missing it prints a notice and exits 0 without
// any network call.
//
// Clean-up (cleanup.mjs): leftovers of earlier runs are found by the
// "[live-check]" marker and archived first; what this run creates is
// archived at the end, also on failure, SIGINT/SIGTERM and the script
// deadline (2 minutes are reserved for it). Objects with no API removal
// route are counted in the summary.
//
// The import save step sends what the app sends when the user saves the
// reviewed draft without changes (mobile/src/features/recipes/draft.ts),
// except the title, which gets the marker. No match, amount or nutrient is
// decided here.
//
// Env: API_URL, SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, RECIPE_URLS
// (whitespace-separated), MIN_IMPORTS (default 3), LIVE_CHECK_EMAIL,
// LIVE_CHECK_PASSWORD, LIVE_CHECK_DEADLINE_MS (default 11 min),
// GITHUB_STEP_SUMMARY.

import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { amountFromSuggestion, saveBodyFromDraft } from './draftBody.mjs';
import { checkRecipeNutrition, round, statedKcal } from './sanity.mjs';
import { MARKER, cleanupCreated, cleanupLeftovers, createRegistry, markTitle } from './cleanup.mjs';
import { buildSummary } from './summary.mjs';
import { readCredentials, budget } from './config.mjs';

const env = process.env;
const API = (env.API_URL ?? '').replace(/\/$/, '');
const SB = (env.SUPABASE_URL ?? '').replace(/\/$/, '');
const KEY = env.SUPABASE_PUBLISHABLE_KEY ?? '';
const URLS = (env.RECIPE_URLS ?? '').split(/\s+/).filter(Boolean);
const MIN_IMPORTS = Number(env.MIN_IMPORTS ?? 3);
const BUDGET = budget(env);

const rows = []; // { step, result, detail }
const recipeRows = [];
const findings = [];
const cleanupNotes = [];
let failed = false;
let skipped = false;
let interrupted = null;

const sweepCtl = new AbortController();
let cleanupCtl = null;
const sweepTimer = setTimeout(() => sweepCtl.abort(Object.assign(new Error('script deadline reached'), { name: 'DeadlineError' })), BUDGET.sweepMs);
sweepTimer.unref();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    // On cancel the runner sends SIGINT, then SIGTERM about 7.5 s later,
    // then kills. The first signal stops the sweep; clean-up then runs on a
    // short budget (BUDGET.interruptCleanupMs). Later signals are ignored so
    // clean-up keeps going until the runner kills the process.
    if (interrupted) return;
    interrupted = sig;
    console.log(`::warning::Received ${sig}; stopping the sweep and cleaning up.`);
    sweepCtl.abort(Object.assign(new Error(sig), { name: 'InterruptError' }));
  });
}

const mask = (v) => v && console.log(`::add-mask::${v}`);
const step = (name, ok, detail = '') => {
  rows.push({ step: name, result: ok ? 'PASS' : 'FAIL', detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed = true;
  return ok;
};
const info = (name, detail) => {
  rows.push({ step: name, result: 'INFO', detail });
  console.log(`INFO ${name} — ${detail}`);
};

async function http(method, url, { token, body, headers = {}, timeoutMs = 90_000, signal } = {}) {
  const h = { accept: 'application/json', ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (signal) signals.push(signal);
  const res = await fetch(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.any(signals) });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}
const sbAuth = (method, path, body, opts = {}) => http(method, `${SB}/auth/v1${path}`, { body, headers: { apikey: KEY }, signal: sweepCtl.signal, ...opts });
/** Error code from an API error body, never its free text (it may echo input). */
const errCode = (r) => r.json?.error?.details?.reason ?? r.json?.error?.code ?? r.json?.error_code ?? r.json?.code ?? '';

function writeSummary() {
  const out = buildSummary({
    api: API,
    overall: skipped ? 'SKIPPED' : failed ? 'FAIL' : 'PASS',
    rows,
    recipeRows,
    findings,
    cleanup: cleanupNotes,
  });
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, out);
  console.log('\n' + out);
}

async function main() {
  const creds = readCredentials(env);
  if (!creds.ok) {
    skipped = true;
    const msg = `${creds.missing.join(' and ')} not set in environment live-check; nothing was signed up or used. Owner steps: docs/INTEGRATION_STATUS.md, Live check account.`;
    console.log(`::notice title=Live check skipped::${msg}`);
    info('Test account credentials', msg);
    return;
  }
  for (const name of ['API_URL', 'SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY']) if (!env[name]) throw new Error(`${name} is not set`);

  // 0. API awake (Render may cold-start).
  let health = null;
  for (let i = 0; i < 6 && health?.status !== 200 && !sweepCtl.signal.aborted; i++) {
    health = await http('GET', `${API}/health`, { timeoutMs: 60_000, signal: sweepCtl.signal }).catch(() => null);
    if (health?.status !== 200) await sleep(10_000, undefined, { signal: sweepCtl.signal }).catch(() => {});
  }
  if (!step('DEV API health', health?.status === 200, `status ${health?.status ?? 'none'}`)) return;

  // 1. Sign in to the dedicated test account (never sign up).
  const signin = await sbAuth('POST', '/token?grant_type=password', { email: creds.email, password: creds.password });
  const token = signin.json?.access_token ?? null;
  mask(token);
  mask(signin.json?.refresh_token);
  if (!step('Test account signs in', signin.status === 200 && !!token, `status ${signin.status}${token ? '' : ` ${signin.json?.error_code ?? signin.json?.error ?? ''}`}`.trim())) {
    findings.push('The dedicated DEV test account could not sign in: check that its email is confirmed and that LIVE_CHECK_EMAIL / LIVE_CHECK_PASSWORD match it.');
    return;
  }

  const api = (method, path, body) => http(method, `${API}${path}`, { token, body, signal: sweepCtl.signal });
  const registry = createRegistry();
  let base = null;
  try {
    const profiles = await api('GET', '/v1/profiles');
    const profile = profiles.json?.data?.[0] ?? null;
    if (!step('Test account has a profile', profiles.status === 200 && !!profile?.id, `status ${profiles.status}`)) return;
    base = `/v1/profiles/${profile.id}`;

    try {
      const left = await cleanupLeftovers(api, base);
      info('Leftovers of earlier runs', `${left.plansArchived} marked plans archived now, ${left.plansFailed} could not be archived, ${left.plansAlreadyArchived} already archived; ${left.recipesLeft} marked recipes on the account (reused by later runs; no delete route)`);
      cleanupNotes.push(`Start: ${left.plansArchived} leftover ${MARKER} meal plans archived (${left.plansFailed} failed, ${left.plansAlreadyArchived} already archived). ${left.recipesLeft} ${MARKER} recipes from earlier runs stay on the account and are reused (one recipe per link; the API has no recipe delete or archive route).`);
      if (left.plansFailed) findings.push(`${left.plansFailed} leftover ${MARKER} meal plans could not be archived.`);
    } catch (err) {
      info('Leftovers of earlier runs', `not checked (${err?.name ?? 'error'})`);
    }

    await sweep(api, base, registry);
  } catch (err) {
    step('Sweep ran to completion', false, describeError(err));
  } finally {
    if (base) await runCleanup(token, base, registry);
    // Revoke this run's refresh token (best effort; the account stays).
    await http('POST', `${SB}/auth/v1/logout`, { token, headers: { apikey: KEY }, timeoutMs: 10_000 }).catch(() => null);
  }
}

async function runCleanup(token, base, registry) {
  const ms = interrupted ? BUDGET.interruptCleanupMs : BUDGET.cleanupMs;
  cleanupCtl = new AbortController();
  const timer = setTimeout(() => cleanupCtl.abort(), ms);
  timer.unref();
  const api = (method, path, body) => http(method, `${API}${path}`, { token, body, timeoutMs: 30_000, signal: cleanupCtl.signal });
  const res = await cleanupCreated(api, base, registry, { isAborted: () => cleanupCtl.signal.aborted });
  clearTimeout(timer);
  const plans = registry.items.filter((i) => i.kind === 'meal_plan').length;
  step('Clean-up: meal plans created by this run archived', res.failed === 0 && res.skipped === 0, `${res.archived}/${plans} archived${res.failed ? `, ${res.failed} failed` : ''}${res.skipped ? `, ${res.skipped} not reached in time` : ''}`);
  const n = res.notRemovable;
  cleanupNotes.push(`End: ${res.archived}/${plans} meal plans from this run archived. Not removable (no API route, left on the test account): ${n.recipe} recipes, ${n.recipe_import} recipe imports, ${n.grocery_list} grocery lists.`);
}

function describeError(err) {
  if (err?.name === 'DeadlineError' || sweepCtl.signal.reason?.name === 'DeadlineError') return 'script deadline reached; cleaned up';
  if (interrupted) return `interrupted by ${interrupted}; cleaned up`;
  return err instanceof Error ? `${err.name}: ${err.message.slice(0, 120)}` : 'error';
}

async function sweep(api, base, registry) {
  // 3. Import + save + nutrition per URL.
  const saved = [];
  for (const url of URLS) {
    let host;
    try {
      host = new URL(url).hostname.replace(/^www\./, '');
    } catch {
      host = 'invalid URL';
    }
    const row = { host, import: '-', saved: '-', lines: '-', calculated: '-', kcal: '-', macros: '-', page: '-', sanity: '-' };
    recipeRows.push(row);
    if (host === 'invalid URL') continue;
    const imp = await api('POST', `${base}/recipe-imports`, { url, idempotency_key: `lc-${randomUUID()}` });
    registry.add('recipe_import', imp.json?.id);
    const status = imp.json?.status;
    row.import = imp.status >= 400 ? `HTTP ${imp.status} ${errCode(imp)}` : `${status}${imp.json?.error_code ? ` (${imp.json.error_code})` : ''}`;
    if (status !== 'needs_confirmation' || !imp.json?.draft) continue;
    const draft = imp.json.draft;
    const auto = draft.ingredients.filter((i) => i.suggestion?.auto && amountFromSuggestion(i.suggestion.amount)).length;
    const sugg = draft.ingredients.filter((i) => i.suggestion).length - auto;
    row.lines = `${draft.ingredients.length} (${auto} / ${sugg} / ${draft.ingredients.length - auto - sugg})`;
    const pageKcal = statedKcal(draft.source_nutrition);
    row.page = pageKcal === null ? 'not stated' : String(pageKcal);
    if (draft.servings === null) findings.push(`${host}: page gives no numeric servings; the sweep used 4, as a user would type a number.`);
    let recipe;
    if (imp.json.existing_recipe_id) {
      // The API keeps one recipe per source link per profile (409 on a second
      // save), so on the fixed test account a page saved by an earlier run is
      // reused: the import is still checked, the save is not repeated.
      const existing = await api('GET', `${base}/recipes/${imp.json.existing_recipe_id}`);
      if (existing.status !== 200) {
        row.sanity = `existing recipe HTTP ${existing.status}`;
        continue;
      }
      recipe = existing.json;
      row.saved = 'reused';
    } else {
      const body = saveBodyFromDraft(draft, 4);
      body.title = markTitle(body.title);
      const save = await api('POST', `${base}/recipe-imports/${imp.json.id}/save`, body);
      if (save.status !== 201) {
        row.sanity = `save HTTP ${save.status} ${errCode(save)}`;
        findings.push(`${host}: saving the unchanged draft returned ${save.status} ${errCode(save)}.`);
        continue;
      }
      recipe = save.json;
      row.saved = 'new';
      registry.add('recipe', recipe?.id);
    }
    const nut = await api('GET', `${base}/recipes/${recipe.id}/nutrition`);
    if (nut.status !== 200) {
      row.sanity = `nutrition HTTP ${nut.status}`;
      continue;
    }
    const check = checkRecipeNutrition(nut.json);
    const f = check.figures;
    row.calculated = `${f.calculated}/${f.total}`;
    row.kcal = f.kcal === null ? 'null' : `${round(f.kcal)} (${f.coverage})`;
    row.macros = [f.protein, f.carbs, f.fat].map((v) => (v === null ? '–' : round(v))).join(' / ');
    row.sanity = check.ok ? 'PASS' : `FAIL: ${check.checks.filter((c) => !c.ok).map((c) => `${c.name} (${c.detail})`).join('; ')}`;
    if (!check.ok) findings.push(`${host}: nutrition sanity — ${row.sanity}`);
    if (pageKcal !== null && f.kcal !== null && f.coverage === 'complete') {
      const ratio = f.kcal / pageKcal;
      if (ratio < 0.5 || ratio > 2) findings.push(`${host}: calculated ${round(f.kcal)} kcal/serving vs page ${pageKcal} with complete coverage (ratio ${ratio.toFixed(2)}); informational.`);
    }
    saved.push({ host, recipe, check });
  }
  const imported = recipeRows.filter((r) => r.import === 'needs_confirmation').length;
  step('Website import (13A)', imported >= MIN_IMPORTS, `${imported}/${URLS.length} imported (need ${MIN_IMPORTS})`);
  const savedNew = recipeRows.filter((r) => r.saved === 'new').length;
  const reused = recipeRows.filter((r) => r.saved === 'reused').length;
  step('Imported drafts save unchanged (or reuse the earlier save)', saved.length === imported, `${saved.length}/${imported}: ${savedNew} saved now, ${reused} reused from an earlier run (one recipe per link)`);
  if (imported > 0 && savedNew === 0) info('Save path', 'not exercised this run: every imported page was already saved on the test account by an earlier run');
  const sane = saved.filter((s) => s.check.ok).length;
  step('Ingredient nutrition present and sane (13B)', saved.length > 0 && sane === saved.length, `${sane}/${saved.length} recipes within bounds`);
  if (!saved.length) return;

  // 4. Meal plan (12E): tomorrow in Asia/Dubai, one dinner with every saved recipe at 1 serving.
  const tomorrow = new Date(Date.now() + 24 * 3600 * 1000).toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' });
  const plan = await api('POST', `${base}/meal-plans`, { name: markTitle(`Live check ${env.GITHUB_RUN_ID ?? 'local'}`), start_date: tomorrow, end_date: tomorrow, local_timezone: 'Asia/Dubai' });
  registry.add('meal_plan', plan.json?.id);
  if (!step('Create meal plan', plan.status === 201, `status ${plan.status} ${errCode(plan)}`.trim())) return;
  const planId = plan.json.id;
  const day = await api('POST', `${base}/meal-plans/${planId}/days`, { plan_date: tomorrow });
  const dayId = day.json?.days?.[0]?.id;
  if (!step('Add plan day', day.status === 201 && !!dayId, `status ${day.status}`)) return;
  const items = saved.map((s) => ({ type: 'recipe', recipe_id: s.recipe.id, recipe_version_id: s.recipe.current_version?.id, servings: 1 }));
  const meal = await api('POST', `${base}/meal-plans/${planId}/days/${dayId}/meals`, { meal_type: 'dinner', items });
  if (!step('Plan a meal with the imported recipes', meal.status === 201, `status ${meal.status} ${errCode(meal)}, ${items.length} recipes`.trim())) return;
  const planNut = await api('GET', `${base}/meal-plans/${planId}/nutrition`);
  const planKcal = planNut.json?.whole_plan?.summary?.energy_kcal?.value ?? null;
  const sumKcal = saved.reduce((a, s) => a + (s.check.figures.kcal ?? 0), 0);
  step('Plan nutrition readable', planNut.status === 200 && planKcal !== null, `status ${planNut.status}, plan ${round(planKcal)} kcal`);
  if (planKcal !== null) {
    const diff = sumKcal === 0 ? Math.abs(planKcal) : Math.abs(planKcal - sumKcal) / sumKcal;
    step('Plan energy = sum of recipe servings (12E vs 13B)', diff <= 0.01, `plan ${round(planKcal)} vs recipes ${round(sumKcal)} kcal`);
  }
  const confirm = await api('POST', `${base}/meal-plans/${planId}/confirm`, {});
  if (!step('Confirm plan', confirm.status === 200, `status ${confirm.status} ${errCode(confirm)}`.trim())) return;

  // 5. Grocery list and shopping (12F).
  const gen = await api('POST', `${base}/meal-plans/${planId}/grocery-lists`, {});
  registry.add('grocery_list', gen.json?.id);
  const gItems = gen.json?.items ?? [];
  if (!step('Generate grocery list', gen.status === 201 && gItems.length > 0, `status ${gen.status} ${errCode(gen)}, ${gItems.length} items`.trim())) return;
  const badQty = gItems.filter((i) => typeof i.quantity === 'number' && !(i.quantity > 0)).length;
  step('Grocery quantities positive', badQty === 0, `${badQty} non-positive of ${gItems.length}`);
  const shop = await api('GET', `${base}/grocery-lists/${gen.json.id}/shopping`);
  step('Shopping view readable', shop.status === 200 && Array.isArray(shop.json?.items), `status ${shop.status}, ${shop.json?.items?.length ?? 0} items`);
}

try {
  await main();
} catch (err) {
  step('Sweep ran to completion', false, describeError(err));
} finally {
  clearTimeout(sweepTimer);
  if (interrupted) step('Run not interrupted', false, interrupted);
  writeSummary();
}
process.exit(failed ? 1 : 0);
