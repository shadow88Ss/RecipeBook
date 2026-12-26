#!/usr/bin/env node
// Live verification sweep against DEV (roadmap item 4).
//
//   website import (13A) -> ingredient nutrition (13B) -> meal plan (12E)
//   -> grocery list and shopping view (12F) -> account deletion (P1)
//
// Runs only from GitHub Actions (.github/workflows/live-check.yml). It uses
// NO secrets: a throwaway DEV account is created through Supabase sign-up
// with the public (publishable) key the app itself ships, and deleted at the
// end through DELETE /v1/account. Nothing personal is printed: the synthetic
// email, password and tokens are masked, and the summary holds only recipe
// hosts, counts and nutrition figures.
//
// The import save step sends exactly what the app sends when the user saves
// the reviewed draft without changes (mobile/src/features/recipes/draft.ts):
// automatic matches with an amount are confirmed, other suggestions travel
// unconfirmed. No match, amount or nutrient is decided here.
//
// Env: API_URL, SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, RECIPE_URLS
// (whitespace-separated), MIN_IMPORTS (default 3), GITHUB_STEP_SUMMARY.

import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { amountFromSuggestion, saveBodyFromDraft } from './draftBody.mjs';
import { checkRecipeNutrition, round, statedKcal } from './sanity.mjs';

const API = must('API_URL').replace(/\/$/, '');
const SB = must('SUPABASE_URL').replace(/\/$/, '');
const KEY = must('SUPABASE_PUBLISHABLE_KEY');
const URLS = (process.env.RECIPE_URLS ?? '').split(/\s+/).filter(Boolean);
const MIN_IMPORTS = Number(process.env.MIN_IMPORTS ?? 3);

const rows = []; // { step, result, detail }
const recipeRows = []; // per-recipe table
const findings = [];
let failed = false;

function must(name) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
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

async function http(method, url, { token, body, headers = {}, timeoutMs = 90_000 } = {}) {
  const h = { accept: 'application/json', ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}
const api = (method, path, token, body) => http(method, `${API}${path}`, { token, body });
const sbAuth = (method, path, body) => http(method, `${SB}/auth/v1${path}`, { body, headers: { apikey: KEY } });
/** Error code from an API error body, never its free text (it may echo input). */
const errCode = (r) => r.json?.error?.details?.reason ?? r.json?.error?.code ?? r.json?.error_code ?? r.json?.code ?? '';

function writeSummary() {
  const lines = [];
  lines.push('## DEV live verification sweep');
  lines.push('');
  lines.push(`API: \`${API}\` · run at ${new Date().toISOString()} · overall: **${failed ? 'FAIL' : 'PASS'}**`);
  lines.push('');
  lines.push('| Step | Result | Detail |', '|---|---|---|');
  for (const r of rows) lines.push(`| ${r.step} | ${r.result} | ${String(r.detail).replace(/\|/g, '/')} |`);
  if (recipeRows.length) {
    lines.push('', '### Recipes', '');
    lines.push('| Host | Import | Ingredients (auto / suggested / none) | Calculated | kcal/serving | P / C / F g | Page kcal | Sanity |', '|---|---|---|---|---|---|---|---|');
    for (const r of recipeRows) lines.push(`| ${r.host} | ${r.import} | ${r.lines} | ${r.calculated} | ${r.kcal} | ${r.macros} | ${r.page} | ${r.sanity} |`);
  }
  if (findings.length) {
    lines.push('', '### Findings', '');
    for (const f of findings) lines.push(`- ${f}`);
  }
  lines.push('', 'No personal data: synthetic throwaway account, deleted at the end. Evidence level: DEV.');
  const out = lines.join('\n') + '\n';
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, out);
  console.log('\n' + out);
}

async function main() {
  // 0. API awake (Render may cold-start).
  let health = null;
  for (let i = 0; i < 6 && health?.status !== 200; i++) {
    health = await http('GET', `${API}/health`, { timeoutMs: 60_000 }).catch(() => null);
    if (health?.status !== 200) await new Promise((r) => setTimeout(r, 10_000));
  }
  if (!step('DEV API health', health?.status === 200, `status ${health?.status ?? 'none'}`)) return;

  // 1. Does DEV sign-up confirm email? Never sign up when it does (no bounce mail).
  const settings = await sbAuth('GET', '/settings');
  if (!step('Supabase auth settings readable', settings.status === 200, `status ${settings.status}`)) return;
  const autoconfirm = settings.json?.mailer_autoconfirm === true;
  const signupDisabled = settings.json?.disable_signup === true;
  info('DEV email sign-up', `signup ${signupDisabled ? 'disabled' : 'enabled'}, email confirmation ${autoconfirm ? 'not required (autoconfirm on)' : 'REQUIRED'}`);
  if (signupDisabled || !autoconfirm) {
    step('Throwaway account can be created without email', false, 'DEV requires email confirmation or sign-up is off; see docs/INTEGRATION_STATUS.md "Live check account"');
    findings.push('DEV sign-up needs email confirmation, so a throwaway account cannot be created with the public key alone. No sign-up was attempted.');
    return;
  }

  // 2. Throwaway account.
  const email = `livecheck+${Date.now()}-${randomBytes(4).toString('hex')}@example.com`;
  const password = `Lc-${randomBytes(18).toString('base64url')}9!`;
  mask(email);
  mask(password);
  const signup = await sbAuth('POST', '/signup', { email, password });
  let token = signup.json?.access_token ?? signup.json?.session?.access_token ?? null;
  mask(token);
  if (!step('Sign-up creates a session', signup.status === 200 && !!token, `status ${signup.status}${token ? '' : `, ${signup.json?.error_code ?? signup.json?.code ?? 'no session'}`}`)) return;

  let accountCreated = true;
  try {
    await sweep(token);
  } finally {
    // 7. Delete the account (step-up: fresh password sign-in first).
    if (accountCreated) {
      const signin = await sbAuth('POST', '/token?grant_type=password', { email, password });
      const fresh = signin.json?.access_token ?? null;
      mask(fresh);
      step('Re-sign-in before deletion (step-up)', signin.status === 200 && !!fresh, `status ${signin.status}`);
      const del = await api('DELETE', '/v1/account', fresh ?? token, { confirm: 'DELETE' });
      const deleted = step('DELETE /v1/account', del.status === 204, `status ${del.status} ${errCode(del)}`.trim());
      if (deleted) {
        const after = await sbAuth('POST', '/token?grant_type=password', { email, password });
        step('Deleted account can no longer sign in', after.status === 400, `status ${after.status}`);
      } else {
        findings.push('The throwaway account could NOT be deleted; it is a synthetic livecheck+…@example.com DEV account to remove through the Supabase dashboard.');
      }
    }
  }
}

async function sweep(token) {
  const profiles = await api('GET', '/v1/profiles', token);
  const profile = profiles.json?.data?.[0] ?? profiles.json?.items?.[0] ?? (Array.isArray(profiles.json) ? profiles.json[0] : null);
  if (!step('Sign-up provisioned one profile', profiles.status === 200 && !!profile?.id, `status ${profiles.status}`)) return;
  const pid = profile.id;
  const base = `/v1/profiles/${pid}`;

  // 3. Import + save + nutrition per URL.
  const saved = [];
  for (const url of URLS) {
    const host = new URL(url).hostname.replace(/^www\./, '');
    const row = { host, import: '-', lines: '-', calculated: '-', kcal: '-', macros: '-', page: '-', sanity: '-' };
    recipeRows.push(row);
    const imp = await api('POST', `${base}/recipe-imports`, token, { url, idempotency_key: `lc-${randomUUID()}` });
    const status = imp.json?.status;
    row.import = imp.status >= 400 ? `HTTP ${imp.status} ${errCode(imp)}` : `${status}${imp.json?.error_code ? ` (${imp.json.error_code})` : ''}`;
    if (status !== 'needs_confirmation' || !imp.json?.draft) continue;
    const draft = imp.json.draft;
    const auto = draft.ingredients.filter((i) => i.suggestion?.auto && amountFromSuggestion(i.suggestion.amount)).length;
    const sugg = draft.ingredients.filter((i) => i.suggestion).length - auto;
    row.lines = `${draft.ingredients.length} (${auto} / ${sugg} / ${draft.ingredients.length - auto - sugg})`;
    const pageKcal = statedKcal(draft.source_nutrition);
    row.page = pageKcal === null ? 'not stated' : String(pageKcal);
    if (draft.servings === null) findings.push(`${host}: page gives no numeric servings ("${draft.yield_text ?? 'none'}"); the sweep used 4, as a user would type a number.`);
    const body = saveBodyFromDraft(draft, 4);
    const save = await api('POST', `${base}/recipe-imports/${imp.json.id}/save`, token, body);
    if (save.status !== 201) {
      row.sanity = `save HTTP ${save.status} ${errCode(save)}`;
      findings.push(`${host}: saving the unchanged draft returned ${save.status} ${errCode(save)}.`);
      continue;
    }
    const recipe = save.json;
    const nut = await api('GET', `${base}/recipes/${recipe.id}/nutrition`, token);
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
  step('Imported drafts save unchanged', saved.length === imported, `${saved.length}/${imported}`);
  const sane = saved.filter((s) => s.check.ok).length;
  step('Ingredient nutrition present and sane (13B)', saved.length > 0 && sane === saved.length, `${sane}/${saved.length} recipes within bounds`);
  if (!saved.length) return;

  // 4. Meal plan (12E): tomorrow in Asia/Dubai, one dinner with every saved recipe at 1 serving.
  const tomorrow = new Date(Date.now() + 24 * 3600 * 1000).toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' });
  const plan = await api('POST', `${base}/meal-plans`, token, { name: 'Live check', start_date: tomorrow, end_date: tomorrow, local_timezone: 'Asia/Dubai' });
  if (!step('Create meal plan', plan.status === 201, `status ${plan.status} ${errCode(plan)}`.trim())) return;
  const planId = plan.json.id;
  const day = await api('POST', `${base}/meal-plans/${planId}/days`, token, { plan_date: tomorrow });
  const dayId = day.json?.days?.[0]?.id;
  if (!step('Add plan day', day.status === 201 && !!dayId, `status ${day.status}`)) return;
  const items = saved.map((s) => ({ type: 'recipe', recipe_id: s.recipe.id, recipe_version_id: s.recipe.current_version_id, servings: 1 }));
  const meal = await api('POST', `${base}/meal-plans/${planId}/days/${dayId}/meals`, token, { meal_type: 'dinner', items });
  if (!step('Plan a meal with the imported recipes', meal.status === 201, `status ${meal.status} ${errCode(meal)}, ${items.length} recipes`.trim())) return;
  const planNut = await api('GET', `${base}/meal-plans/${planId}/nutrition`, token);
  const planKcal = planNut.json?.whole_plan?.summary?.energy_kcal?.value ?? null;
  const sumKcal = saved.reduce((a, s) => a + (s.check.figures.kcal ?? 0), 0);
  step('Plan nutrition readable', planNut.status === 200 && planKcal !== null, `status ${planNut.status}, plan ${round(planKcal)} kcal`);
  if (planKcal !== null) {
    const diff = sumKcal === 0 ? Math.abs(planKcal) : Math.abs(planKcal - sumKcal) / sumKcal;
    step('Plan energy = sum of recipe servings (12E vs 13B)', diff <= 0.01, `plan ${round(planKcal)} vs recipes ${round(sumKcal)} kcal`);
  }
  const confirm = await api('POST', `${base}/meal-plans/${planId}/confirm`, token, {});
  if (!step('Confirm plan', confirm.status === 200, `status ${confirm.status} ${errCode(confirm)}`.trim())) return;

  // 5. Grocery list and shopping (12F).
  const gen = await api('POST', `${base}/meal-plans/${planId}/grocery-lists`, token, {});
  const gItems = gen.json?.items ?? [];
  if (!step('Generate grocery list', gen.status === 201 && gItems.length > 0, `status ${gen.status} ${errCode(gen)}, ${gItems.length} items`.trim())) return;
  const badQty = gItems.filter((i) => typeof i.quantity === 'number' && !(i.quantity > 0)).length;
  step('Grocery quantities positive', badQty === 0, `${badQty} non-positive of ${gItems.length}`);
  const shop = await api('GET', `${base}/grocery-lists/${gen.json.id}/shopping`, token);
  step('Shopping view readable', shop.status === 200 && Array.isArray(shop.json?.items), `status ${shop.status}, ${shop.json?.items?.length ?? 0} items`);
}

try {
  await main();
} catch (err) {
  step('Sweep ran to completion', false, err instanceof Error ? err.name + ': ' + err.message.slice(0, 120) : 'error');
} finally {
  writeSummary();
}
process.exit(failed ? 1 : 0);
