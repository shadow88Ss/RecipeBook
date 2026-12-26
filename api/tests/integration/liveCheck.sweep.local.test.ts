// QA (2026-12-26) — runs the DEV live-check sweep (scripts/ci/live-check/
// run.mjs) UNCHANGED against a local API + local Postgres, so a contract
// mismatch between the sweep and the API routes (save-draft body, plan
// creation/confirm, grocery generation, shopping view, account deletion)
// shows up offline instead of first on DEV. TEST FIXTURES ONLY.
//
// What is local here, and why:
//   - the API is the real createApp() on an ephemeral port, over the real
//     migration chain and RLS harness;
//   - recipe pages come from an in-memory fetcher (no network), in the
//     schema.org JSON-LD shape the sweep imports;
//   - Supabase Auth is a minimal stub of the three endpoints the sweep calls
//     (GET /settings, POST /signup, POST /token?grant_type=password). Sign-up
//     inserts auth.users + auth.identities, so the real provisioning trigger
//     creates the account and its first Profile; tokens are HS256 test tokens
//     with a fresh `amr` sign-in timestamp (what recent_authentication() reads).
//
// It cannot check DEV itself (D-020: DEV sign-up needs email confirmation).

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
const users = new Map<string, { id: string; password: string }>();
const deletes: string[] = [];

/** Minimal Supabase Auth stub: only what run.mjs calls. */
function createAuthStub() {
  const app = express();
  app.use(express.json());
  app.get('/auth/v1/settings', (_req, res) => {
    res.json({ disable_signup: false, mailer_autoconfirm: true });
  });
  app.post('/auth/v1/signup', async (req, res) => {
    const { email, password } = req.body as { email: string; password: string };
    const id = randomUUID();
    await pool.query('insert into auth.users (id, email) values ($1, $2)', [id, email]);
    await pool.query("insert into auth.identities (user_id, provider, identity_data, provider_id) values ($1, 'email', $2, $3)", [id, JSON.stringify({ sub: id, email }), id]);
    users.set(email, { id, password });
    res.json({ access_token: signTestToken(id, { authenticatedAtSeconds: Math.floor(Date.now() / 1000) }), user: { id } });
  });
  app.post('/auth/v1/token', async (req, res) => {
    const { email, password } = req.body as { email: string; password: string };
    const user = users.get(email);
    const exists = user ? (await pool.query('select 1 from auth.users where id = $1', [user.id])).rowCount === 1 : false;
    if (req.query.grant_type !== 'password' || !user || !exists || user.password !== password) {
      res.status(400).json({ error_code: 'invalid_credentials' });
      return;
    }
    res.json({ access_token: signTestToken(user.id, { authenticatedAtSeconds: Math.floor(Date.now() / 1000) }) });
  });
  return app;
}

async function listen(app: express.Express): Promise<{ server: Server; url: string }> {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function runSweep(recipeUrls: string[], minImports = 3): Promise<{ code: number | null; out: string }> {
  const child = spawn(process.execPath, [RUN_MJS], {
    env: {
      PATH: process.env.PATH ?? '',
      API_URL: apiUrl,
      SUPABASE_URL: authUrl,
      SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_local_test_placeholder',
      RECIPE_URLS: recipeUrls.join(' '),
      MIN_IMPORTS: String(minImports),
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

async function accountsLeft(): Promise<number> {
  const ids = [...users.values()].map((u) => u.id);
  const r = await pool.query<{ n: string }>(
    'select (select count(*) from auth.users where id = any($1::uuid[])) + (select count(*) from account where id = any($1::uuid[])) + (select count(*) from profile where account_id = any($1::uuid[])) as n',
    [ids],
  );
  return Number(r.rows[0]?.n);
}

beforeAll(async () => {
  pool = await rebuildTestDatabase('recipebook_api_test_livecheck_local');
  const client = await pool.connect();
  try {
    await applyPlan(client, buildPlan({ SRLegacyFoods: CATALOG }, MANIFEST), { release: 'LIVECHECK-LOCAL-TEST', dryRun: false });
  } finally {
    client.release();
  }
  const api = createApp({ profileRepository: new PgHarnessProfileRepository(pool), scopedDbFactory: new PgHarnessScopedDbFactory(pool), jwtSecret: TEST_JWT_SECRET, logger, pageFetcher: fakeFetcher });
  // Record account deletions so the failure-path test can prove cleanup ran.
  const outer = express();
  outer.use((req, _res, next) => {
    if (req.method === 'DELETE' && req.path === '/v1/account') deletes.push(req.path);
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
  // D-023 (QA 2026-12-26): run.mjs plans each recipe with
  // `recipe_version_id: s.recipe.current_version_id`, but the save response
  // (recipe detail DTO, recipe.service.ts) carries `current_version.id`, not
  // `current_version_id`; the planned item has no version id, so
  // "Plan a meal with the imported recipes" is 400 VALIDATION_ERROR and the
  // sweep stops before confirm, grocery and shopping. With that one field
  // read as `current_version?.id` this test passes in full (QA run, same
  // day). `it.fails` until the fix lands — then change it to `it`.
  it.fails('runs end to end and PASSES: import, save, nutrition, plan, confirm, grocery, shopping, account deletion', async () => {
    const { code, out } = await runSweep(Object.keys(PAGES));
    for (const step of [
      'DEV API health',
      'Supabase auth settings readable',
      'Sign-up creates a session',
      'Sign-up provisioned one profile',
      'Website import (13A)',
      'Imported drafts save unchanged',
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
      'Re-sign-in before deletion (step-up)',
      'DELETE /v1/account',
      'Deleted account can no longer sign in',
    ]) {
      expect(lineFor(out, step), out).toMatch(/^PASS /);
    }
    expect(out).toContain('page gives no numeric servings');
    expect(out).not.toContain('could NOT be deleted');
    expect(code, out).toBe(0);
    expect(await accountsLeft()).toBe(0);
  }, 120_000);

  it('a failure mid-sweep still deletes the throwaway account (cleanup in finally) and exits 1', async () => {
    const before = deletes.length;
    // An unparseable URL makes `new URL()` throw inside the sweep, after sign-up.
    const { code, out } = await runSweep(['not-a-url', ...Object.keys(PAGES)]);
    expect(lineFor(out, 'Sweep ran to completion'), out).toMatch(/^FAIL /);
    expect(lineFor(out, 'DELETE /v1/account'), out).toMatch(/^PASS /);
    expect(lineFor(out, 'Deleted account can no longer sign in'), out).toMatch(/^PASS /);
    expect(deletes.length).toBe(before + 1);
    expect(code).toBe(1);
    expect(await accountsLeft()).toBe(0);
  }, 120_000);

  it('too few imports fails the import step but the sweep still cleans up', async () => {
    const { code, out } = await runSweep(['https://kitchen-one.example-recipes.com/missing-page', ...Object.keys(PAGES).slice(0, 1)], 2);
    expect(lineFor(out, 'Website import (13A)'), out).toMatch(/^FAIL .*1\/2 imported/);
    expect(lineFor(out, 'DELETE /v1/account'), out).toMatch(/^PASS /);
    expect(code).toBe(1);
    expect(await accountsLeft()).toBe(0);
  }, 120_000);
});
