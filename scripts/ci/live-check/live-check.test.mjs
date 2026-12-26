// node --test scripts/ci/live-check/live-check.test.mjs — offline checks of
// the live sweep: nutrition sanity bounds, the app-equivalent save body,
// clean-up ordering, the missing-secret path, summary escaping, and run.mjs
// end to end against a local fake API (clean-up on failure, SIGTERM and the
// script deadline). No network access beyond 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRecipeNutrition, statedKcal } from './sanity.mjs';
import { saveBodyFromDraft } from './draftBody.mjs';
import { CLEANUP_ORDER, hasMarker, MARKER, archiveMealPlan, cleanupCreated, cleanupLeftovers, createRegistry, markTitle, orderForCleanup } from './cleanup.mjs';
import { buildSummary, mdEscape } from './summary.mjs';
import { budget, readCredentials } from './config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

const s = (kcal, p, c, f) => ({
  energy_kcal: { value: kcal, coverage: 'complete' },
  protein_g: { value: p },
  carbohydrate_g: { value: c },
  fat_g: { value: f },
});
const body = (per, whole, servings = 4, extra = {}) => ({
  ingredient_count: 5,
  calculated_ingredient_count: 4,
  per_serving: { servings, summary: per, nutrients: [{ nutrient_key: 'sodium', value: 600 }] },
  whole_recipe: { summary: whole },
  ingredients: [{ nutrition_status: 'calculated', calculation: { normalized_quantity: { quantity: 200, unit: 'g' } } }],
  ...extra,
});

test('a plausible recipe passes every bound', () => {
  const r = checkRecipeNutrition(body(s(400, 20, 40, 18), s(1600, 80, 160, 72)));
  assert.equal(r.ok, true, JSON.stringify(r.checks));
  assert.equal(r.figures.kcal, 400);
});

test('no calculated ingredient fails (13B chain not proven)', () => {
  const r = checkRecipeNutrition({ ...body(s(null, null, null, null), s(null, null, null, null)), calculated_ingredient_count: 0 });
  assert.equal(r.ok, false);
  assert.ok(r.checks.find((c) => c.name === 'at least one ingredient calculated' && !c.ok));
  assert.ok(r.checks.find((c) => c.name === 'energy per serving present' && !c.ok));
});

test('an implausible serving (unit error) fails', () => {
  const r = checkRecipeNutrition(body(s(9000, 20, 40, 18), s(36000, 80, 160, 72)));
  assert.equal(r.ok, false);
  assert.ok(r.checks.find((c) => c.name.startsWith('energy per serving within') && !c.ok));
});

test('macros far from energy fail the Atwater check; within 35 % passes', () => {
  assert.equal(checkRecipeNutrition(body(s(400, 60, 60, 30), s(1600, 240, 240, 120))).ok, false); // 750 kcal from macros
  assert.equal(checkRecipeNutrition(body(s(400, 20, 50, 20), s(1600, 80, 200, 80))).ok, true); // 460 kcal, 15 %
});

test('per serving must equal whole / servings', () => {
  assert.equal(checkRecipeNutrition(body(s(400, 20, 40, 18), s(2000, 80, 160, 72))).ok, false);
});

test('an ingredient above 5 kg fails; sodium above 10 g fails', () => {
  const heavy = body(s(400, 20, 40, 18), s(1600, 80, 160, 72));
  heavy.ingredients = [{ nutrition_status: 'calculated', calculation: { normalized_quantity: { quantity: 12000, unit: 'g' } } }];
  assert.equal(checkRecipeNutrition(heavy).ok, false);
  const salty = body(s(400, 20, 40, 18), s(1600, 80, 160, 72));
  salty.per_serving.nutrients = [{ nutrient_key: 'sodium', value: 25000 }];
  assert.equal(checkRecipeNutrition(salty).ok, false);
});

test('page-stated calories parse for information only', () => {
  assert.equal(statedKcal({ values: [{ field: 'calories', text: '1,250 kcal' }] }), 1250);
  assert.equal(statedKcal({ values: [{ field: 'fatContent', text: '3 g' }] }), null);
  assert.equal(statedKcal(null), null);
});

test('save body equals what the app sends for an unchanged draft', () => {
  const draft = {
    title: ' Pancakes ',
    description: '',
    servings: null,
    instructions: ['Mix.', ' Cook. '],
    ingredients: [
      { text: '2 cups flour', quantity: 2, unit: 'cup', suggestion: { food_id: 'f1', name: 'Flour', confidence: 0.95, auto: true, amount: { quantity: 2, serving_id: 's1' } } },
      { text: '1 cup milk', quantity: 1, unit: 'cup', suggestion: { food_id: 'f2', name: 'Milk', confidence: 0.9, auto: true, amount: { quantity: 240, unit: 'ml' } } },
      { text: '1 pinch salt', quantity: 1, suggestion: { food_id: 'f3', name: 'Salt', confidence: 0.6, auto: false, amount: null } },
      { text: 'butter, to serve' },
      { text: '3 eggs', quantity: 3, suggestion: { food_id: 'f4', name: 'Egg', confidence: 0.97, auto: true, amount: null } },
    ],
  };
  assert.deepEqual(saveBodyFromDraft(draft, 4), {
    title: 'Pancakes',
    description: null,
    servings: 4,
    instructions: ['Mix.', 'Cook.'],
    ingredients: [
      { text: '2 cups flour', food_id: 'f1', quantity: 2, serving_id: 's1' },
      { text: '1 cup milk', food_id: 'f2', quantity: 240, unit: 'ml' },
      { text: '1 pinch salt', quantity: 1, suggested_food_id: 'f3', suggestion_confidence: 0.6 },
      { text: 'butter, to serve' },
      // auto without a calculable amount is NOT pre-linked (same as the app)
      { text: '3 eggs', quantity: 3, suggested_food_id: 'f4', suggestion_confidence: 0.97 },
    ],
  });
});

// ---------------------------------------------------------------- clean-up

/** Fake api(method, path, body) recording every call. */
function fakeApi(handler) {
  const calls = [];
  const api = async (method, path, body) => {
    calls.push({ method, path, body });
    return handler(method, path, body) ?? { status: 404, json: null };
  };
  return { api, calls };
}

test('clean-up order: grocery lists, then meal plans, then recipes, then imports; newest first', () => {
  const reg = createRegistry();
  reg.add('recipe_import', 'i1');
  reg.add('recipe', 'r1');
  reg.add('recipe_import', 'i2');
  reg.add('recipe', 'r2');
  reg.add('meal_plan', 'p1');
  reg.add('grocery_list', 'g1');
  reg.add('recipe', null); // failed create: nothing to clean
  assert.deepEqual(CLEANUP_ORDER, ['grocery_list', 'meal_plan', 'recipe', 'recipe_import']);
  assert.deepEqual(orderForCleanup(reg.items).map((i) => i.id), ['g1', 'p1', 'r2', 'r1', 'i2', 'i1']);
  assert.throws(() => reg.add('account', 'a1'));
});

test('cleanupCreated archives this run\'s plans and reports what has no route', async () => {
  const status = { p1: 'active', p2: 'draft' };
  const { api, calls } = fakeApi((m, path, body) => {
    const id = path.split('/').pop();
    if (m === 'GET') return { status: 200, json: { status: status[id] } };
    if (m === 'PATCH') {
      status[id] = body.status;
      return { status: 200, json: {} };
    }
  });
  const reg = createRegistry();
  reg.add('recipe_import', 'i1');
  reg.add('recipe', 'r1');
  reg.add('meal_plan', 'p1');
  reg.add('meal_plan', 'p2');
  reg.add('grocery_list', 'g1');
  const res = await cleanupCreated(api, '/v1/profiles/x', reg);
  assert.equal(res.archived, 2);
  assert.equal(res.failed, 0);
  assert.deepEqual(res.notRemovable, { grocery_list: 1, recipe: 1, recipe_import: 1 });
  assert.deepEqual(status, { p1: 'archived', p2: 'archived' });
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path.split('/').pop()} ${c.body?.status ?? ''}`.trim()),
    ['GET p2', 'PATCH p2 cancelled', 'PATCH p2 archived', 'GET p1', 'PATCH p1 cancelled', 'PATCH p1 archived'],
  );
  assert.ok(!calls.some((c) => c.method === 'DELETE'), 'never deletes anything');
});

test('cleanupCreated never throws, counts failures and stops archiving when time ran out', async () => {
  const { api } = fakeApi(() => {
    throw Object.assign(new Error('x'), { name: 'TimeoutError' });
  });
  const reg = createRegistry();
  reg.add('meal_plan', 'p1');
  reg.add('meal_plan', 'p2');
  const res = await cleanupCreated(api, '/b', reg);
  assert.equal(res.failed, 2);
  const res2 = await cleanupCreated(api, '/b', reg, { isAborted: () => true });
  assert.equal(res2.skipped, 2);
});

test('archive path follows the API transitions', async () => {
  for (const [from, expected] of [['draft', ['cancelled', 'archived']], ['active', ['cancelled', 'archived']], ['completed', ['archived']], ['cancelled', ['archived']], ['archived', []]]) {
    const { api, calls } = fakeApi(() => ({ status: 200, json: {} }));
    const r = await archiveMealPlan(api, '/b', 'p', from);
    assert.equal(r.ok, true);
    assert.deepEqual(calls.map((c) => c.body.status), expected);
  }
  const { api } = fakeApi(() => ({ status: 409, json: {} }));
  assert.equal((await archiveMealPlan(api, '/b', 'p', 'draft')).ok, false);
});

test('leftovers of earlier runs: only marked plans are archived, marked recipes are counted, pages followed', async () => {
  const { api, calls } = fakeApi((m, path) => {
    if (m === 'GET' && path.includes('/meal-plans') && !path.includes('cursor')) {
      return { status: 200, json: { data: [{ id: 'a', name: `${MARKER} Live check 1`, status: 'active' }, { id: 'b', name: 'Family week', status: 'draft' }], pagination: { nextCursor: 'c2' } } };
    }
    if (m === 'GET' && path.includes('/meal-plans')) {
      return { status: 200, json: { data: [{ id: 'c', name: `${MARKER} Live check 2`, status: 'archived' }, { id: 'd', name: `${MARKER} Live check 3`, status: 'completed' }], pagination: { nextCursor: null } } };
    }
    if (m === 'GET' && path.includes('/recipes')) {
      return { status: 200, json: { data: [{ title: `${MARKER} Pancakes` }, { title: 'Grandma live-check soup' }], pagination: { nextCursor: null } } };
    }
    if (m === 'PATCH') return { status: 200, json: {} };
  });
  const out = await cleanupLeftovers(api, '/v1/profiles/x');
  assert.deepEqual(out, { plansArchived: 2, plansFailed: 0, plansAlreadyArchived: 1, recipesLeft: 1 });
  const patched = calls.filter((c) => c.method === 'PATCH').map((c) => c.path.split('/').pop());
  assert.ok(!patched.includes('b'), 'an unmarked plan is never touched');
  assert.deepEqual([...new Set(patched)], ['a', 'd']);
});

test('the marker is added to titles and the title stays within the API limit', () => {
  assert.equal(markTitle(' Pancakes '), '[live-check] Pancakes');
  assert.equal(markTitle('x'.repeat(300)).length, 200);
  assert.ok(markTitle('x'.repeat(300)).startsWith(MARKER));
});

// ---------------------------------------------------------- config, summary

test('missing secrets are reported by name, values never returned when missing', () => {
  assert.deepEqual(readCredentials({}), { ok: false, missing: ['LIVE_CHECK_EMAIL', 'LIVE_CHECK_PASSWORD'] });
  assert.deepEqual(readCredentials({ LIVE_CHECK_EMAIL: 'a@b.c', LIVE_CHECK_PASSWORD: ' ' }), { ok: false, missing: ['LIVE_CHECK_PASSWORD'] });
  assert.equal(readCredentials({ LIVE_CHECK_EMAIL: 'a@b.c', LIVE_CHECK_PASSWORD: 'pw' }).ok, true);
});

test('time budget: under the 15 min job timeout with 2 min reserved for clean-up', () => {
  const b = budget({});
  assert.equal(b.totalMs, 11 * 60_000);
  assert.equal(b.cleanupMs, 2 * 60_000);
  assert.equal(b.sweepMs + b.cleanupMs, b.totalMs);
  assert.ok(b.totalMs + 60_000 < 15 * 60_000);
  assert.equal(budget({ LIVE_CHECK_DEADLINE_MS: '99999999' }).totalMs, 11 * 60_000, 'cannot be raised past the default');
  assert.equal(budget({ LIVE_CHECK_DEADLINE_MS: '4000' }).cleanupMs, 2000);
});

test('summary escapes third-party Markdown/HTML and caps its length', () => {
  const evil = 'Serves 4 [click](https://evil.example) ![x](https://t.example/p.png) <img src=x onerror=alert(1)> | col | **bold** @owner\n# heading\n- item `code`';
  const e = mdEscape(evil);
  assert.ok(!/[^\\][[\]()<>|*`#@]/.test(` ${e}`.replace(/\\./g, '')), `unescaped special character in: ${e}`);
  assert.ok(!e.includes('\n'));
  assert.ok(!e.includes('https://'), 'no autolink survives (colon escaped)');
  assert.equal(mdEscape('a'.repeat(500), 20).length, 20);
  assert.ok(mdEscape('a'.repeat(500), 20).endsWith('…'));
  assert.equal(mdEscape(null), '');
  const md = buildSummary({ api: 'https://api', overall: 'FAIL', rows: [{ step: 's', result: 'FAIL', detail: evil }], recipeRows: [{ host: 'evil|host', import: 'x', lines: '', calculated: '', kcal: '', macros: '', page: '', sanity: evil }], findings: [evil, ...Array(40).fill('f')], cleanup: ['c'] });
  const tableRows = md.split('\n').filter((l) => l.startsWith('| s ') || l.startsWith('| evil'));
  for (const row of tableRows) {
    const unescapedPipes = row.replace(/\\\|/g, '').split('|').length - 1;
    assert.ok(unescapedPipes === 4 || unescapedPipes === 10, `table row keeps its columns: ${row}`);
  }
  assert.ok(!/(^|[^\\])[<>]/m.test(md.replace(/^\|.*\| (Step|Host) \|.*$/gm, '')), 'no unescaped < or >');
  assert.ok(!/(^|[^\\])\]\\?\(/.test(md), 'no link syntax');
  assert.ok(md.includes('11 more'), 'findings list is capped');
});

// ------------------------------------------------- run.mjs end to end (local)

const PID = '11111111-1111-4111-8111-111111111111';
const nutritionBody = { ingredient_count: 1, calculated_ingredient_count: 1, per_serving: { servings: 2, summary: s(400, 20, 40, 18), nutrients: [] }, whole_recipe: { summary: s(800, 40, 80, 36) }, ingredients: [] };

/** A local fake of the DEV API + Supabase auth. mode: { confirm: 200|500, grocery: 'ok'|'hang' }. */
async function fakeServer(mode = {}) {
  const log = [];
  const plans = {};
  const hung = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      const url = new URL(req.url, 'http://x');
      const p = url.pathname;
      log.push({ method: req.method, path: p, search: url.search, body });
      const send = (status, json) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(json === undefined ? '' : JSON.stringify(json));
      };
      const b = `/v1/profiles/${PID}`;
      if (p === '/health') return send(200, { ok: true });
      if (p === '/auth/v1/token') return send(200, { access_token: 'tok-abc', refresh_token: 'ref-abc' });
      if (p === '/auth/v1/logout') return send(204);
      if (p === '/v1/profiles') return send(200, { data: [{ id: PID }] });
      if (req.method === 'GET' && p === `${b}/meal-plans`) return send(200, { data: [{ id: 'old1', name: `${MARKER} Live check 0`, status: 'active' }, { id: 'mine', name: 'My week', status: 'draft' }], pagination: { nextCursor: null } });
      if (req.method === 'GET' && p === `${b}/recipes`) return send(200, { data: [{ title: `${MARKER} Old` }], pagination: { nextCursor: null } });
      if (p === `${b}/recipes/r1`) return send(200, { id: 'r1', title: `${MARKER} Soup`, current_version: { id: 'v1' } });
      if (p === `${b}/recipe-imports`) return send(201, { id: 'imp1', status: 'needs_confirmation', existing_recipe_id: mode.existing ? 'r1' : null, draft: { title: 'Soup', description: '', servings: 2, instructions: ['Cook'], ingredients: [{ text: '1 cup lentils' }], source_nutrition: null } });
      if (p === `${b}/recipe-imports/imp1/save`) return send(201, { id: 'r1', current_version: { id: 'v1' } });
      if (p === `${b}/recipes/r1/nutrition`) return send(200, nutritionBody);
      if (req.method === 'POST' && p === `${b}/meal-plans`) {
        plans.mp1 = 'draft';
        return send(201, { id: 'mp1' });
      }
      if (p === `${b}/meal-plans/mp1/days`) return send(201, { days: [{ id: 'd1' }] });
      if (p === `${b}/meal-plans/mp1/days/d1/meals`) {
        // Like plannedItemInputSchema: a recipe item needs its version id (D-023).
        if (!body.items.every((i) => i.recipe_id && i.recipe_version_id)) return send(400, { error: { code: 'VALIDATION_ERROR' } });
        return send(201, {});
      }
      if (p === `${b}/meal-plans/mp1/nutrition`) return send(200, { whole_plan: { summary: { energy_kcal: { value: 400 } } } });
      if (p === `${b}/meal-plans/mp1/confirm`) {
        if ((mode.confirm ?? 200) !== 200) return send(mode.confirm, { error: { code: 'internal' } });
        plans.mp1 = 'active';
        return send(200, {});
      }
      if (p === `${b}/meal-plans/mp1/grocery-lists`) {
        if (mode.grocery === 'hang') return hung.push(res);
        return send(201, { id: 'g1', items: [{ quantity: 1 }] });
      }
      if (p === `${b}/grocery-lists/g1/shopping`) return send(200, { items: [] });
      const m = /\/meal-plans\/([^/]+)$/.exec(p);
      if (m && req.method === 'GET') return send(200, { status: plans[m[1]] ?? 'active' });
      if (m && req.method === 'PATCH') {
        plans[m[1]] = body.status;
        return send(200, {});
      }
      return send(404, { error: { code: 'not_found' } });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const close = () => {
    for (const r of hung) r.destroy();
    server.closeAllConnections?.();
    return new Promise((r) => server.close(r));
  };
  return { url, log, plans, close };
}

function runSweep(url, extraEnv = {}, { onStdout } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'livecheck-'));
  const summaryFile = join(dir, 'summary.md');
  const child = spawn(process.execPath, [join(HERE, 'run.mjs')], {
    env: {
      PATH: process.env.PATH,
      API_URL: url,
      SUPABASE_URL: url,
      SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
      RECIPE_URLS: 'https://recipes.example/soup',
      MIN_IMPORTS: '1',
      GITHUB_STEP_SUMMARY: summaryFile,
      GITHUB_RUN_ID: '42',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => {
    out += d;
    onStdout?.(out, child);
  });
  child.stderr.on('data', (d) => (out += d));
  return new Promise((resolve) => child.on('exit', (code) => resolve({ code, out, summary: (() => { try { return readFileSync(summaryFile, 'utf8'); } catch { return ''; } })() })));
}

const SECRETS = { LIVE_CHECK_EMAIL: 'tester+livecheck@mail.example', LIVE_CHECK_PASSWORD: 'pw-not-real-123' };
const patches = (log) => log.filter((r) => r.method === 'PATCH').map((r) => `${r.path.split('/').pop()} ${r.body.status}`);

test('missing secrets: notice, neutral exit 0, no request at all (never signs up)', async () => {
  const srv = await fakeServer();
  try {
    const r = await runSweep(srv.url, { LIVE_CHECK_EMAIL: 'only-email@mail.example' });
    assert.equal(r.code, 0);
    assert.match(r.out, /::notice title=Live check skipped::LIVE_CHECK_PASSWORD not set/);
    assert.equal(srv.log.length, 0, 'no network call when a secret is missing');
    assert.match(r.summary, /overall: \*\*SKIPPED\*\*/);
    assert.ok(!r.out.includes('only-email@mail.example'));
  } finally {
    await srv.close();
  }
});

test('green run: signs in (never signs up), archives leftovers first and its own plan last, no PII printed', async () => {
  const srv = await fakeServer();
  try {
    const r = await runSweep(srv.url, SECRETS);
    assert.equal(r.code, 0, r.out);
    const paths = srv.log.map((l) => `${l.method} ${l.path}`);
    assert.ok(!paths.some((p) => p.includes('/signup')), 'never signs up');
    assert.ok(!paths.some((p) => p.startsWith('DELETE')), 'never deletes the account or anything else');
    assert.deepEqual(patches(srv.log), ['old1 cancelled', 'old1 archived', 'mp1 cancelled', 'mp1 archived']);
    const firstImport = paths.findIndex((p) => p.endsWith('/recipe-imports'));
    const leftoverArchive = srv.log.findIndex((l) => l.method === 'PATCH' && l.path.endsWith('/old1'));
    assert.ok(leftoverArchive < firstImport, 'leftovers are cleaned before new objects are created');
    assert.equal(srv.log.find((l) => l.path.endsWith('/save')).body.title, '[live-check] Soup');
    assert.match(srv.log.find((l) => l.method === 'POST' && l.path.endsWith('/meal-plans')).body.name, /^\[live-check\] /);
    assert.equal(srv.plans.mine, undefined, 'an unmarked plan is never touched');
    assert.ok(paths.at(-1).endsWith('/auth/v1/logout'));
    assert.ok(!r.out.includes(SECRETS.LIVE_CHECK_EMAIL) && !r.out.includes(SECRETS.LIVE_CHECK_PASSWORD));
    assert.match(r.summary, /1 recipes, 1 recipe imports, 1 grocery lists/);
  } finally {
    await srv.close();
  }
});

test('a failed step still cleans up what the run created', async () => {
  const srv = await fakeServer({ confirm: 500 });
  try {
    const r = await runSweep(srv.url, SECRETS);
    assert.equal(r.code, 1);
    assert.deepEqual(patches(srv.log), ['old1 cancelled', 'old1 archived', 'mp1 cancelled', 'mp1 archived']);
    assert.equal(srv.plans.mp1, 'archived');
    assert.match(r.summary, /Clean\\-up/);
  } finally {
    await srv.close();
  }
});

test('SIGTERM mid-run stops the sweep and cleans up', async () => {
  const srv = await fakeServer({ grocery: 'hang' });
  try {
    let sent = false;
    const watcher = setInterval(() => {}, 50);
    const r = await runSweep(srv.url, SECRETS, {
      onStdout: (out, child) => {
        if (!sent && out.includes('PASS Confirm plan')) {
          sent = true;
          setTimeout(() => child.kill('SIGTERM'), 200);
        }
      },
    });
    clearInterval(watcher);
    assert.ok(sent);
    assert.equal(r.code, 1);
    assert.equal(srv.plans.mp1, 'archived');
    assert.match(r.out, /Received SIGTERM/);
    assert.match(r.summary, /interrupted by SIGTERM; cleaned up/);
  } finally {
    await srv.close();
  }
});

test('script deadline stops a hanging step and keeps time for clean-up', async () => {
  const srv = await fakeServer({ grocery: 'hang' });
  try {
    const t0 = Date.now();
    const r = await runSweep(srv.url, { ...SECRETS, LIVE_CHECK_DEADLINE_MS: '4000' });
    assert.ok(Date.now() - t0 < 15_000);
    assert.equal(r.code, 1);
    assert.equal(srv.plans.mp1, 'archived');
    assert.match(r.summary, /script deadline reached; cleaned up/);
  } finally {
    await srv.close();
  }
});

test('a page saved by an earlier run is reused (one recipe per link), not saved again', async () => {
  const srv = await fakeServer({ existing: true });
  try {
    const r = await runSweep(srv.url, SECRETS);
    assert.equal(r.code, 0, r.out);
    assert.ok(!srv.log.some((l) => l.path.endsWith('/save')), 'no second save');
    const meal = srv.log.find((l) => l.path.endsWith('/meals'));
    assert.equal(meal.body.items[0].recipe_version_id, 'v1');
    assert.match(r.out, /1\/1: 0 saved now, 1 reused/);
    assert.match(r.out, /INFO Save path — not exercised this run/);
    assert.equal(srv.plans.mp1, 'archived');
  } finally {
    await srv.close();
  }
});

test('security S3: only titles that start with the marker count as live-check data', () => {
  assert.equal(hasMarker('[live-check] Live check 1'), true);
  assert.equal(hasMarker('notes [live-check] ideas'), false);
  assert.equal(hasMarker('[live-check]x'), false);
});
