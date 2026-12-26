// QA (2026-12-26), adapted by devops-release for the D-020 redesign —
// runs the DEV live-check sweep (scripts/ci/live-check/run.mjs) UNCHANGED
// against a local API + local Postgres, so a contract mismatch between the
// sweep and the API routes (save-draft body, plan creation/confirm, grocery
// generation, shopping view, clean-up by archiving) shows up offline instead
// of first on DEV. TEST FIXTURES ONLY.
//
// What is local here, and why:
//   - the API is the real createApp() on an ephemeral port, over the real
//     migration chain and RLS harness;
//   - recipe pages come from an in-memory fetcher (no network), in the
//     schema.org JSON-LD shape the sweep imports;
//   - Supabase Auth is a minimal stub of the endpoints the sweep calls
//     (POST /token?grant_type=password, POST /logout). There is NO sign-up
//     endpoint: the dedicated test account is created once in beforeAll by
//     inserting auth.users + auth.identities, so the real provisioning
//     trigger creates the account and its first Profile, as when the owner
//     signs up in the app. Tokens are HS256 test tokens.
//
// It cannot check DEV itself (D-020: needs the owner's test account + the
// `live-check` environment secrets).

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import path from 'node:path';
import express from 'express';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { logger } from '../../src/lib/logger';
import { applyPlan } from '../../src/ingestion/usda/apply';
import { buildPlan } from '../../src/ingestion/usda/plan';
import { PageFetchError, type PageFetcher } from '../../src/domain/recipeImports/pageFetcher';
import { PgHarnessProfileRepository } from '../helpers/pgHarnessProfileRepository';
import { PgHarnessScopedDbFactory } from '../helpers/pgHarnessScopedDb';
import { rebuildTestDatabase } from '../helpers/testDb';
import { signTestToken, TEST_JWT_SECRET } from '../helpers/jwt';

const RUN_MJS = path.resolve(__dirname, '../../../scripts/ci/live-check/run.mjs');

const NUTRIENT_IDS: Record<string, [number, string, string, string]> = {
  energy: [1008, '208', 'Energy', 'kcal'],
  protein: [1003, '203', 'Protein', 'g'],
  carbohydrate: [1005, '205', 'Carbohydrate, by difference', 'g'],
  fat: [1004, '204', 'Total lipid (fat)', 'g'],
  fiber: [1079, '291', 'Fiber, total dietary', 'g'],
  sodium: [1093, '307', 'Sodium, Na', 'mg'],
};
type Values = Partial<Record<keyof typeof NUTRIENT_IDS, number>>;
const srFood = (fdcId: number, ndb: string, description: string, values: Values, portions: Array<[number, string, number]>) => ({
  fdcId,
  description,
  dataType: 'SR Legacy',
  ndbNumber: ndb,
  foodCategory: { description: 'Test catalog' },
  foodNutrients: Object.entries(values).map(([key, amount]) => {
    const [id, number, name, unitName] = NUTRIENT_IDS[key]!;
    return { nutrient: { id, number, name, unitName }, amount };
  }),
  foodPortions: portions.map(([amount, modifier, gramWeight], i) => ({ amount, modifier, gramWeight, sequenceNumber: i + 1, measureUnit: { name: 'undetermined' } })),
});
// Values per 100 g as in the Layer 13B fixture (USDA SR Legacy transcriptions).
const CATALOG = [
  srFood(168462, '11457', 'Spinach, raw', { energy: 23, protein: 2.86, carbohydrate: 3.63, fat: 0.39, fiber: 2.2, sodium: 79 }, [[1, 'cup', 30], [1, 'bunch', 340]]),
  srFood(171287, '01123', 'Egg, whole, raw, fresh', { energy: 143, protein: 12.56, carbohydrate: 0.72, fat: 9.51, fiber: 0, sodium: 142 }, [[1, 'large', 50], [1, 'medium', 44]]),
  srFood(171413, '04053', 'Oil, olive, salad or cooking', { energy: 884, protein: 0, carbohydrate: 0, fat: 100, fiber: 0, sodium: 2 }, [[1, 'tbsp', 13.5], [1, 'tsp', 4.5]]),
  srFood(169761, '20081', 'Wheat flour, white, all-purpose, enriched, bleached', { energy: 364, protein: 10.33, carbohydrate: 76.31, fat: 0.98, fiber: 2.7, sodium: 2 }, [[1, 'cup', 125]]),
  srFood(173468, '02047', 'Salt, table', { energy: 0, protein: 0, carbohydrate: 0, fat: 0, fiber: 0, sodium: 38758 }, [[1, 'tsp', 6]]),
  srFood(169230, '11215', 'Garlic, raw', { energy: 149, protein: 6.36, carbohydrate: 33.06, fat: 0.5, fiber: 2.1, sodium: 17 }, [[1, 'clove', 3]]),
  srFood(168878, '20045', 'Rice, white, long-grain, regular, cooked, enriched, with salt', { energy: 130, protein: 2.69, carbohydrate: 28.17, fat: 0.28, fiber: 0.4, sodium: 382 }, [[1, 'cup', 158]]),
];
const MANIFEST = { manifest_version: 1, name: 'livecheck-local-test', source: { system: 'usda_fdc', dataset: 'sr_legacy' }, foods: CATALOG.map((f) => ({ ndb_number: f.ndbNumber, description: f.description })) };

const page = (recipe: Record<string, unknown>) => `<html><head><script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'Recipe', ...recipe })}</script></head><body></body></html>`;
const PAGES: Record<string, string> = {
  'https://kitchen-one.example-recipes.com/spinach-omelette': page({
    name: 'Spinach Omelette',
    recipeYield: '2 servings',
    recipeIngredient: ['3 large eggs', '2 cups fresh spinach, washed', '1 tbsp olive oil', '1 tsp salt', 'black pepper, to taste'],
    recipeInstructions: ['Whisk.', 'Cook.'],
    nutrition: { '@type': 'NutritionInformation', calories: '250 calories' },
  }),
  'https://kitchen-two.example-recipes.com/garlic-rice': page({
    name: 'Garlic Rice',
    recipeYield: '4',
    recipeIngredient: ['2 cups cooked rice', '3 cloves garlic, minced', '2 tbsp olive oil'],
    recipeInstructions: ['Fry the garlic.', 'Add the rice.'],
  }),
  'https://kitchen-three.example-recipes.com/flatbread': page({
    name: 'Flatbread',
    // No numeric yield: the sweep must fall back to 4 servings and report it.
    recipeYield: 'one large tray',
    recipeIngredient: ['1 cup all-purpose flour', '1 tbsp olive oil', '1 tsp salt', 'water'],
    recipeInstructions: ['Mix.', 'Bake.'],
  }),
};
const fakeFetcher: PageFetcher = {
  async fetchPage(url) {
    const html = PAGES[url];
    if (html === undefined) throw new PageFetchError('http_error', false, 404);
    return { finalUrl: url, status: 200, contentType: 'text/html', html };
  },
};

let pool: Pool;
let apiServer: Server;
let authServer: Server;
let apiUrl = '';
let authUrl = '';
const TEST_EMAIL = 'tester+livecheck@mail.example';
const TEST_PASSWORD = 'local-test-password-not-real';
let accountId = '';
let profileId = '';
/** Every request the sweep made: "METHOD /path" (API and auth stub). */
const requests: string[] = [];
let stallGroceryMs = 0;

/** Minimal Supabase Auth stub: sign-in and sign-out only (no sign-up route). */
function createAuthStub() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    requests.push(`${req.method} ${req.path}`);
    next();
  });
  app.post('/auth/v1/token', (req, res) => {
    const { email, password } = req.body as { email: string; password: string };
    if (req.query.grant_type !== 'password' || email !== TEST_EMAIL || password !== TEST_PASSWORD) {
      res.status(400).json({ error_code: 'invalid_credentials' });
      return;
    }
    res.json({ access_token: signTestToken(accountId, { authenticatedAtSeconds: Math.floor(Date.now() / 1000) }), refresh_token: 'local-refresh' });
  });
  app.post('/auth/v1/logout', (_req, res) => {
    res.status(204).end();
  });
  return app;
}

async function listen(app: express.Express): Promise<{ server: Server; url: string }> {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function runSweep(recipeUrls: string[], opts: { minImports?: number; env?: Record<string, string> } = {}): Promise<{ code: number | null; out: string }> {
  const child = spawn(process.execPath, [RUN_MJS], {
    env: {
      PATH: process.env.PATH ?? '',
      API_URL: apiUrl,
      SUPABASE_URL: authUrl,
      SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_local_test_placeholder',
      RECIPE_URLS: recipeUrls.join(' '),
      MIN_IMPORTS: String(opts.minImports ?? 3),
      LIVE_CHECK_EMAIL: TEST_EMAIL,
      LIVE_CHECK_PASSWORD: TEST_PASSWORD,
      GITHUB_RUN_ID: 'local',
      ...opts.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString()));
  child.stderr.on('data', (d: Buffer) => (out += d.toString()));
  const [code] = (await once(child, 'exit')) as [number | null];
  return { code, out };
}

const lineFor = (out: string, step: string) => out.split('\n').find((l) => l.startsWith('PASS ' + step) || l.startsWith('FAIL ' + step) || l.startsWith('INFO ' + step)) ?? `(no line for "${step}")`;

async function accountStillThere(): Promise<boolean> {
  const r = await pool.query<{ n: string }>(
    'select (select count(*) from auth.users where id = $1) + (select count(*) from account where id = $1) + (select count(*) from profile where account_id = $1) as n',
    [accountId],
  );
  return Number(r.rows[0]?.n) === 3;
}

async function planStatuses(): Promise<Record<string, number>> {
  const r = await pool.query<{ marked: boolean; status: string; n: string }>(
    "select name like '[live-check]%' as marked, status, count(*) as n from meal_plan where profile_id = $1 group by 1, 2",
    [profileId],
  );
  const out: Record<string, number> = {};
  for (const row of r.rows) out[`${row.marked ? 'marked' : 'unmarked'}:${row.status}`] = Number(row.n);
  return out;
}

async function apiAs(method: string, urlPath: string, body?: unknown): Promise<{ status: number; json: { id?: string } | null }> {
  const init: RequestInit = {
    method,
    headers: { authorization: `Bearer ${signTestToken(accountId, { authenticatedAtSeconds: Math.floor(Date.now() / 1000) })}`, 'content-type': 'application/json' },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await fetch(`${apiUrl}${urlPath}`, init);
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as { id?: string }) : null };
}

beforeAll(async () => {
  pool = await rebuildTestDatabase('recipebook_api_test_livecheck_local');
  const client = await pool.connect();
  try {
    await applyPlan(client, buildPlan({ SRLegacyFoods: CATALOG }, MANIFEST), { release: 'LIVECHECK-LOCAL-TEST', dryRun: false });
  } finally {
    client.release();
  }
  // The dedicated, already-confirmed test account (the owner creates it in the app on DEV).
  accountId = randomUUID();
  await pool.query('insert into auth.users (id, email) values ($1, $2)', [accountId, TEST_EMAIL]);
  await pool.query("insert into auth.identities (user_id, provider, identity_data, provider_id) values ($1, 'email', $2, $3)", [accountId, JSON.stringify({ sub: accountId, email: TEST_EMAIL }), accountId]);
  const prof = await pool.query<{ id: string }>('select id from profile where account_id = $1', [accountId]);
  profileId = prof.rows[0]!.id;

  const api = createApp({ profileRepository: new PgHarnessProfileRepository(pool), scopedDbFactory: new PgHarnessScopedDbFactory(pool), jwtSecret: TEST_JWT_SECRET, logger, pageFetcher: fakeFetcher });
  const outer = express();
  outer.use((req, _res, next) => {
    requests.push(`${req.method} ${req.path}`);
    // QA: optionally stall grocery generation so the script deadline fires
    // mid-sweep, after the plan exists (abort path, not a FAIL step).
    if (stallGroceryMs > 0 && req.method === 'POST' && req.path.endsWith('/grocery-lists')) {
      setTimeout(() => next(), stallGroceryMs);
      return;
    }
    next();
  });
  outer.use(api);
  ({ server: apiServer, url: apiUrl } = await listen(outer));
  ({ server: authServer, url: authUrl } = await listen(createAuthStub()));
}, 120_000);

afterAll(async () => {
  await new Promise((r) => apiServer?.close(r));
  await new Promise((r) => authServer?.close(r));
  await pool.end();
});

describe('live-check sweep (run.mjs) against the local API', () => {
  it('missing secret: neutral exit 0 and no request at all (never signs up)', async () => {
    const before = requests.length;
    const { code, out } = await runSweep(Object.keys(PAGES), { env: { LIVE_CHECK_PASSWORD: '' } });
    expect(code, out).toBe(0);
    expect(out).toContain('::notice title=Live check skipped::LIVE_CHECK_PASSWORD not set');
    expect(requests.length).toBe(before);
  }, 60_000);

  it('a wrong password fails at sign-in and creates nothing', async () => {
    const before = requests.length;
    const { code, out } = await runSweep(Object.keys(PAGES), { env: { LIVE_CHECK_PASSWORD: 'wrong' } });
    expect(lineFor(out, 'Test account signs in'), out).toMatch(/^FAIL /);
    expect(code).toBe(1);
    expect(requests.slice(before).filter((r) => r.startsWith('POST /v1') || r.startsWith('PATCH'))).toEqual([]);
  }, 60_000);

  // D-023 (QA 2026-12-26): run.mjs planned each recipe with
  // `recipe_version_id: s.recipe.current_version_id`, but the save response
  // (recipe detail DTO) carries `current_version.id`; the plan step was 400.
  // Fixed: run.mjs reads `current_version?.id`.
  it('runs end to end and PASSES: sign-in, import, save, nutrition, plan, confirm, grocery, shopping, clean-up', async () => {
    const before = requests.length;
    const { code, out } = await runSweep(Object.keys(PAGES));
    for (const step of [
      'DEV API health',
      'Test account signs in',
      'Test account has a profile',
      'Website import (13A)',
      'Imported drafts save unchanged (or reuse the earlier save)',
      'Ingredient nutrition present and sane (13B)',
      'Create meal plan',
      'Add plan day',
      'Plan a meal with the imported recipes',
      'Plan nutrition readable',
      'Plan energy = sum of recipe servings (12E vs 13B)',
      'Confirm plan',
      'Generate grocery list',
      'Grocery quantities positive',
      'Shopping view readable',
      'Clean-up: meal plans created by this run archived',
    ]) {
      expect(lineFor(out, step), out).toMatch(/^PASS /);
    }
    expect(out).toContain('page gives no numeric servings');
    expect(code, out).toBe(0);
    const made = requests.slice(before);
    expect(made.some((r) => r.includes('/signup'))).toBe(false);
    expect(made.some((r) => r.startsWith('DELETE'))).toBe(false);
    expect(made.at(-1)).toBe('POST /auth/v1/logout');
    expect(await accountStillThere()).toBe(true);
    expect(await planStatuses()).toEqual({ 'marked:archived': 1 });
    const recipes = await pool.query<{ canonical_title: string }>('select canonical_title from recipe where created_by_profile_id = $1', [profileId]);
    expect(recipes.rows.length).toBe(3);
    expect(recipes.rows.every((r) => r.canonical_title.startsWith('[live-check] '))).toBe(true);
    expect(out).toContain('PASS Imported drafts save unchanged (or reuse the earlier save) — 3/3: 3 saved now, 0 reused');
    expect(out).toContain('3 recipes, 3 recipe imports, 1 grocery lists');
  }, 120_000);

  it('a second run reuses the saved recipes; a failed step still archives the plan it created and exits 1', async () => {
    // 3 pages, 4 required: the import step fails, the rest of the sweep runs on.
    const { code, out } = await runSweep(Object.keys(PAGES), { minImports: 4 });
    expect(lineFor(out, 'Website import (13A)'), out).toMatch(/^FAIL .*3\/3 imported \(need 4\)/);
    expect(lineFor(out, 'Imported drafts save unchanged'), out).toMatch(/^PASS .*3\/3: 0 saved now, 3 reused/);
    expect(lineFor(out, 'Save path'), out).toMatch(/^INFO .*not exercised/);
    expect(lineFor(out, 'Confirm plan'), out).toMatch(/^PASS /);
    expect(lineFor(out, 'Clean-up: meal plans created by this run archived'), out).toMatch(/^PASS .*1\/1 archived/);
    expect(code).toBe(1);
    expect(await planStatuses()).toEqual({ 'marked:archived': 2 });
    const recipes = await pool.query('select 1 from recipe where created_by_profile_id = $1', [profileId]);
    expect(recipes.rowCount).toBe(3);
    expect(await accountStillThere()).toBe(true);
  }, 120_000);

  it('archives marked leftovers of earlier runs first and never touches unmarked plans', async () => {
    const base = `/v1/profiles/${profileId}`;
    const day = '2030-01-15';
    const leftover = await apiAs('POST', `${base}/meal-plans`, { name: '[live-check] Live check interrupted', start_date: day, end_date: day, local_timezone: 'Asia/Dubai' });
    const mine = await apiAs('POST', `${base}/meal-plans`, { name: 'My own week', start_date: day, end_date: day, local_timezone: 'Asia/Dubai' });
    expect([leftover.status, mine.status]).toEqual([201, 201]);
    const { code, out } = await runSweep(Object.keys(PAGES).slice(0, 1), { minImports: 1 });
    expect(lineFor(out, 'Leftovers of earlier runs'), out).toMatch(/^INFO .*1 marked plans archived now, 0 could not be archived, 2 already archived; 3 marked recipes on the account/);
    expect(code, out).toBe(0);
    expect(await planStatuses()).toEqual({ 'marked:archived': 4, 'unmarked:draft': 1 });
  }, 120_000);

  it('QA: the script deadline firing mid-sweep (an abort, not a failed step) still archives the confirmed plan and exits 1', async () => {
    const before = await planStatuses();
    stallGroceryMs = 8_000;
    try {
      // 6 s total: 3 s for the sweep, 3 s reserved for clean-up (config.mjs budget()).
      const { code, out } = await runSweep(Object.keys(PAGES).slice(0, 1), { minImports: 1, env: { LIVE_CHECK_DEADLINE_MS: '6000' } });
      expect(lineFor(out, 'Confirm plan'), out).toMatch(/^PASS /);
      expect(lineFor(out, 'Sweep ran to completion'), out).toMatch(/^FAIL .*script deadline reached/);
      expect(lineFor(out, 'Clean-up: meal plans created by this run archived'), out).toMatch(/^PASS .*1\/1 archived/);
      expect(out).not.toContain('PASS Generate grocery list');
      expect(code).toBe(1);
    } finally {
      stallGroceryMs = 0;
    }
    const after = await planStatuses();
    expect(after['marked:archived']).toBe((before['marked:archived'] ?? 0) + 1);
    expect(Object.keys(after).filter((k) => k.startsWith('marked:') && k !== 'marked:archived')).toEqual([]);
  }, 60_000);
});
