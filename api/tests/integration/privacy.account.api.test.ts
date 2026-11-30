// Privacy layer integration tests — consents, data export and hard account
// deletion (docs/PRIVACY_GAP_REPORT.md P1–P5), against the real migration
// chain and RLS harness. TEST FIXTURES ONLY.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app';
import { logger } from '../../src/lib/logger';
import { PgHarnessProfileRepository } from '../helpers/pgHarnessProfileRepository';
import { PgHarnessScopedDbFactory } from '../helpers/pgHarnessScopedDb';
import { rebuildTestDatabase } from '../helpers/testDb';
import { seedScenario, SEED } from '../helpers/seed';
import { F, seedNutritionFixtures } from '../helpers/nutritionFixtures';
import { signTestToken, TEST_JWT_SECRET } from '../helpers/jwt';

let pool: Pool;
let app: ReturnType<typeof createApp>;

const now = () => Math.floor(Date.now() / 1000);
/** A session whose last password sign-in was `ageSeconds` ago (undefined: no `amr`). */
const as = (account: string, ageSeconds?: number) => {
  const token = signTestToken(account, ageSeconds === undefined ? {} : { authenticatedAtSeconds: now() - ageSeconds });
  const auth = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);
  return {
    get: (path: string) => auth(request(app).get(path)),
    post: (path: string, body: unknown = {}) => auth(request(app).post(path)).send(body as object),
    del: (path: string, body?: unknown) => (body === undefined ? auth(request(app).delete(path)) : auth(request(app).delete(path)).send(body as object)),
  };
};

const PROFILE_A2 = 'b0b0b0b0-0000-4000-8000-0000000000a2';
const D1 = '2026-11-02';
const plans = (profile: string) => `/v1/profiles/${profile}/meal-plans`;

/** Rows in any public table that reference one of the ids through a foreign key to account or profile. */
async function referencesTo(ids: string[]): Promise<Record<string, number>> {
  const { rows: fks } = await pool.query<{ tbl: string; col: string }>(`
    select c.conrelid::regclass::text as tbl, a.attname as col
    from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
    where c.contype = 'f' and c.confrelid in ('account'::regclass, 'profile'::regclass)`);
  const out: Record<string, number> = {};
  for (const { tbl, col } of fks) {
    const { rows } = await pool.query<{ n: string }>(`select count(*) as n from ${tbl} where ${col}::text = any($1)`, [ids]);
    if (Number(rows[0]?.n) > 0) out[`${tbl}.${col}`] = Number(rows[0]?.n);
  }
  for (const [tbl, col] of [['account', 'id'], ['profile', 'id']] as const) {
    const { rows } = await pool.query<{ n: string }>(`select count(*) as n from ${tbl} where ${col}::text = any($1)`, [ids]);
    if (Number(rows[0]?.n) > 0) out[`${tbl}.${col}`] = Number(rows[0]?.n);
  }
  return out;
}

async function rowCounts(): Promise<Record<string, number>> {
  const { rows: tables } = await pool.query<{ t: string }>("select table_name as t from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1");
  const out: Record<string, number> = {};
  for (const { t } of tables) out[t] = Number((await pool.query<{ n: string }>(`select count(*) as n from ${t}`)).rows[0]?.n);
  return out;
}

/** Builds a realistic history for account A across every feature area. */
async function buildHistoryForA() {
  const A = as(SEED.accountA);
  for (const profile of [SEED.profileA, PROFILE_A2]) {
    expect((await A.post(`/v1/profiles/${profile}/goals`, { goal_type: 'maintenance' })).status).toBe(201);
    expect((await A.post(`/v1/profiles/${profile}/nutrition-targets`, { field_name: 'energy', value: 2000, unit: 'kcal' })).status).toBe(201);
    expect((await A.post(`/v1/profiles/${profile}/weight-measurements`, { measured_at: '2026-11-01T07:00:00.000Z', value_kg: 70 })).status).toBe(201);
  }
  expect((await A.post(`/v1/profiles/${SEED.profileA}/clinician-targets`, { field_name: 'protein', value: 120, unit: 'g' })).status).toBe(201);
  const recipe = await A.post(`/v1/profiles/${SEED.profileA}/recipes`, { title: 'A rice bowl', servings: 1, ingredients: [{ text: '100 g rice', food_id: F.rice, quantity: 100, unit: 'g' }] });
  expect(recipe.status).toBe(201);
  const recipeItem = { type: 'recipe', recipe_id: recipe.body.id, recipe_version_id: recipe.body.current_version.id, servings: 1 };
  expect((await A.post(`/v1/profiles/${SEED.profileA}/recipe-variants`, { adjustments_payload: {} })).status).toBeLessThan(500);

  const meal = await A.post(`/v1/profiles/${SEED.profileA}/meals`, {
    meal_type: 'lunch', logged_date: D1, local_timezone: 'Asia/Dubai', consumed_at: `${D1}T08:00:00Z`,
    items: [{ type: 'food', food_id: F.rice, quantity: 150, unit: 'g' }, recipeItem],
  });
  expect(meal.status).toBe(201);

  const plan = await A.post(plans(SEED.profileA), { name: 'Week', start_date: D1, end_date: D1, local_timezone: 'Asia/Dubai' });
  expect(plan.status).toBe(201);
  const day = await A.post(`${plans(SEED.profileA)}/${plan.body.id}/days`, { plan_date: D1 });
  const dayId = day.body.days[0].id;
  const pm = await A.post(`${plans(SEED.profileA)}/${plan.body.id}/days/${dayId}/meals`, { meal_type: "lunch", position: 0, items: [{ type: "food", food_id: F.rice, quantity: 150, unit: "g" }, recipeItem] });
  expect(pm.status, JSON.stringify(pm.body)).toBe(201);
  expect((await A.post(`${plans(SEED.profileA)}/${plan.body.id}/confirm`)).status).toBe(200);
  const detail = await A.get(`${plans(SEED.profileA)}/${plan.body.id}`);
  const [riceItem, recipePlanned] = detail.body.days[0].meals[0].items.map((i: { id: string }) => i.id);
  const mealItemId = meal.body.items[0].id;
  expect((await A.post(`${plans(SEED.profileA)}/${plan.body.id}/items/${riceItem}/actual-links`, { meal_item_id: mealItemId, relationship_type: 'same_item' })).status).toBe(201);
  expect((await A.post(`${plans(SEED.profileA)}/${plan.body.id}/items/${recipePlanned}/skip`, { reason: 'ate out' })).status).toBe(201);

  const list = await A.post(`${plans(SEED.profileA)}/${plan.body.id}/grocery-lists`);
  expect(list.status).toBe(201);
  const lists = `/v1/profiles/${SEED.profileA}/grocery-lists/${list.body.id}`;
  const firstItem = list.body.items[0].id;
  expect((await A.post(`${lists}/items/${firstItem}/already-have`, { quantity: 10, unit: 'g' })).status).toBe(201);
  expect((await A.post(`${lists}/items/${firstItem}/purchases`, { quantity: 100, unit: 'g' })).status).toBe(201);
  expect((await A.post(`${lists}/manual-items`, { name: 'Coffee beans', quantity: 250, unit: 'g' })).status).toBe(201);

  // An audit row with A as the actor (the API writes these for admin and correction flows).
  await pool.query(
    "insert into audit_event (actor_account_id, actor_type, event_type, subject_type, subject_id, occurred_at) values ($1, 'user', 'privacy_test', 'profile', $2, now())",
    [SEED.accountA, SEED.profileA],
  );
  // The Supabase Auth user behind account A.
  await pool.query('insert into auth.users (id, email) values ($1, $2)', [SEED.accountA, 'account-a@example.com']);
  await as(SEED.accountA).post('/v1/account/consents', { document: 'terms', version: '2026-11-30' });
}

beforeAll(async () => {
  pool = await rebuildTestDatabase('recipebook_api_test_privacy');
  await seedScenario(pool);
  await seedNutritionFixtures(pool);
  await pool.query("insert into profile (id, account_id, display_name, is_child) values ($1, $2, 'Profile A2', false)", [PROFILE_A2, SEED.accountA]);
  app = createApp({ profileRepository: new PgHarnessProfileRepository(pool), scopedDbFactory: new PgHarnessScopedDbFactory(pool), jwtSecret: TEST_JWT_SECRET, logger });

  // Account B has its own history, which must survive A's deletion untouched.
  const B = as(SEED.accountB);
  expect((await B.post(`/v1/profiles/${SEED.profileB}/nutrition-targets`, { field_name: 'energy', value: 2500, unit: 'kcal' })).status).toBe(201);
  expect((await B.post(`/v1/profiles/${SEED.profileB}/weight-measurements`, { measured_at: '2026-11-01T07:00:00.000Z', value_kg: 80 })).status).toBe(201);
  expect((await B.post(`/v1/profiles/${SEED.profileB}/recipes`, { title: 'B soup', servings: 2, ingredients: [{ text: 'rice', food_id: F.rice, quantity: 10, unit: 'g' }] })).status).toBe(201);

  await buildHistoryForA();
}, 120_000);

afterAll(async () => {
  await pool.end();
});

describe('consents', () => {
  it('lists required versions and what is still missing', async () => {
    const res = await as(SEED.accountB).get('/v1/account/consents');
    expect(res.status).toBe(200);
    expect(res.body.required).toEqual([{ document: 'terms', version: '2026-11-30' }, { document: 'privacy', version: '2026-11-30' }]);
    expect(res.body.accepted).toEqual([]);
    expect(res.body.missing).toHaveLength(2);
  });

  it('records an acceptance once, for the caller only, and refuses an old version', async () => {
    const B = as(SEED.accountB);
    expect((await B.post('/v1/account/consents', { document: 'privacy', version: '2025-01-01' })).status).toBe(400);
    expect((await B.post('/v1/account/consents', { document: 'cookies', version: '2026-11-30' })).status).toBe(400);
    const first = await B.post('/v1/account/consents', { document: 'privacy', version: '2026-11-30' });
    expect(first.status).toBe(201);
    expect(first.body.missing).toEqual([{ document: 'terms', version: '2026-11-30' }]);
    const again = await B.post('/v1/account/consents', { document: 'privacy', version: '2026-11-30' });
    expect(again.status).toBe(201);
    expect(again.body.accepted).toHaveLength(1);
    const { rows } = await pool.query('select account_id from account_consent where document = $1', ['privacy']);
    expect(rows.map((r) => r.account_id)).toEqual([SEED.accountB]);
    expect((await as(SEED.accountUnrelated).get('/v1/account/consents')).body.accepted).toEqual([]);
  });

  it('cannot be forged for another account or changed afterwards, directly in the database', async () => {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('request.jwt.claim.sub', $1, true)", [SEED.accountUnrelated]);
      await client.query('set local role authenticated');
      // The account and time are forced to the caller and now, whatever is sent.
      const { rows } = await client.query("insert into account_consent (account_id, document, version, accepted_at) values ($1, 'terms', '2026-11-30', '2000-01-01') returning account_id, accepted_at", [SEED.accountB]);
      expect(rows[0].account_id).toBe(SEED.accountUnrelated);
      expect(new Date(rows[0].accepted_at).getFullYear()).toBeGreaterThan(2000);
      await expect(client.query("update account_consent set version = '2026-12-01'")).rejects.toThrow();
      await client.query('rollback');
    } finally {
      client.release();
    }
    const { rows } = await pool.query("select account_id from account_consent where document = 'terms'");
    expect(rows.map((r) => r.account_id)).not.toContain(SEED.accountB);
  });

  it('needs sign-in', async () => {
    expect((await request(app).get('/v1/account/consents')).status).toBe(401);
  });
});

describe('export', () => {
  it('needs a recent sign-in (no amr, or older than 5 minutes)', async () => {
    for (const session of [as(SEED.accountA), as(SEED.accountA, 301)]) {
      const res = await session.get('/v1/account/export');
      expect(res.status).toBe(403);
      expect(res.body.error.details).toEqual({ reason: 'reauthentication_required' });
    }
  });

  it("returns the caller's own data from every area, and nobody else's", async () => {
    const res = await as(SEED.accountA, 10).get('/v1/account/export');
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="myrecipebook-export-\d{4}-\d{2}-\d{2}\.json"/);
    expect(res.headers['cache-control']).toBe('no-store');
    const data = res.body;
    expect(data.format).toBe('myrecipebook-account-export');
    expect(data.account.id).toBe(SEED.accountA);
    expect(data.profiles.map((p: { id: string }) => p.id).sort()).toEqual([SEED.profileA, PROFILE_A2].sort());
    expect(data.consents).toHaveLength(1);
    expect(data.recipes.map((r: { title?: string; id: string }) => r.id)).toHaveLength(1);
    expect(data.recipe_ingredients.length).toBeGreaterThan(0);
    for (const table of ['goal', 'nutrition_target', 'clinician_target', 'weight_measurement', 'meal_log', 'meal_item', 'meal_plan', 'planned_meal_item', 'planned_actual_link', 'planned_meal_item_skip', 'grocery_list', 'grocery_list_item', 'grocery_purchase', 'grocery_manual_item', 'grocery_item_already_have']) {
      expect(data.profile_data[table].length, table).toBeGreaterThan(0);
    }
    const text = JSON.stringify(data);
    expect(text).not.toContain(SEED.accountB);
    expect(text).not.toContain(SEED.profileB);
    expect(text).not.toContain('B soup');
    expect(text).not.toContain('supabase_session_reference');
  });

  it('a guardian with only a grant does not export the child (the owning account does)', async () => {
    const res = await as(SEED.accountViewOnly, 10).get('/v1/account/export');
    expect(res.status).toBe(200);
    expect(res.body.profiles).toEqual([]);
    expect(res.body.guardian_authorizations.map((g: { child_profile_id: string }) => g.child_profile_id)).toEqual([SEED.profileChild]);
  });
});

describe('account deletion', () => {
  it('needs the explicit confirmation body', async () => {
    expect((await as(SEED.accountA, 10).del('/v1/account')).status).toBe(400);
    expect((await as(SEED.accountA, 10).del('/v1/account', { confirm: 'yes' })).status).toBe(400);
  });

  it('needs a recent sign-in, and then changes nothing', async () => {
    const before = await referencesTo([SEED.accountA, SEED.profileA, PROFILE_A2]);
    const res = await as(SEED.accountA, 600).del('/v1/account', { confirm: 'DELETE' });
    expect(res.status).toBe(403);
    expect(res.body.error.details).toEqual({ reason: 'reauthentication_required' });
    expect(await referencesTo([SEED.accountA, SEED.profileA, PROFILE_A2])).toEqual(before);
  });

  it('refuses, and rolls back completely, when another account depends on a record of the caller', async () => {
    // A clinician target that A provided on B's profile is B's history.
    await pool.query(
      "insert into clinician_target (profile_id, field_name, value, unit, source_type, verification_status, provided_by_account_id, entered_at) select $1::uuid, 'fiber', 30, 'g', source_type, verification_status, $2, now() from clinician_target where profile_id = $3 limit 1",
      [SEED.profileB, SEED.accountA, SEED.profileA],
    );
    const before = await rowCounts();
    const res = await as(SEED.accountA, 10).del('/v1/account', { confirm: 'DELETE' });
    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual({ reason: 'account_has_shared_records' });
    expect(await rowCounts()).toEqual(before);
    await pool.query("delete from clinician_target where field_name = 'fiber' and provided_by_account_id = $1", [SEED.accountA]);
  });

  it("hard-deletes the account, its profiles and all their data, keeps everyone else's, and anonymizes audit rows", async () => {
    const othersBefore = await referencesTo([SEED.accountB, SEED.profileB, SEED.accountFullManagement, SEED.profileChild]);
    const { rows: auditBefore } = await pool.query("select id from audit_event where event_type = 'privacy_test'");
    expect(Object.keys(await referencesTo([SEED.accountA, SEED.profileA, PROFILE_A2])).length).toBeGreaterThan(15);

    const res = await as(SEED.accountA, 10).del('/v1/account', { confirm: 'DELETE' });
    expect(res.status).toBe(204);

    expect(await referencesTo([SEED.accountA, SEED.profileA, PROFILE_A2])).toEqual({});
    expect((await pool.query('select 1 from auth.users where id = $1', [SEED.accountA])).rowCount).toBe(0);
    const { rows: audit } = await pool.query("select id, actor_account_id from audit_event where event_type = 'privacy_test'");
    expect(audit).toEqual([{ id: auditBefore[0]?.id, actor_account_id: null }]);
    expect(await referencesTo([SEED.accountB, SEED.profileB, SEED.accountFullManagement, SEED.profileChild])).toEqual(othersBefore);
    expect((await as(SEED.accountB).get(`/v1/profiles/${SEED.profileB}/nutrition-targets`)).status).toBe(200);
  });

  it('a guardian deleting their account loses the grant; the child and its owner keep everything', async () => {
    const childBefore = await referencesTo([SEED.profileChild, SEED.accountFullManagement]);
    const res = await as(SEED.accountViewOnly, 10).del('/v1/account', { confirm: 'DELETE' });
    expect(res.status).toBe(204);
    expect(await referencesTo([SEED.accountViewOnly])).toEqual({});
    const childAfter = await referencesTo([SEED.profileChild, SEED.accountFullManagement]);
    expect(childAfter['guardian_authorization.child_profile_id']).toBe((childBefore['guardian_authorization.child_profile_id'] ?? 0) - 1);
    expect(childAfter['profile.id']).toBe(1);
  });

  it('cannot be called through the database without a recent sign-in', async () => {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('request.jwt.claim.sub', $1, true)", [SEED.accountB]);
      await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: SEED.accountB, amr: [{ method: 'password', timestamp: now() - 3600 }] })]);
      await client.query('set local role authenticated');
      await expect(client.query('select delete_my_account()')).rejects.toMatchObject({ code: 'P0401' });
      await client.query('rollback');
    } finally {
      client.release();
    }
    expect((await pool.query('select 1 from account where id = $1', [SEED.accountB])).rowCount).toBe(1);
  });

  it('is not executable by anonymous callers', async () => {
    const { rows } = await pool.query("select has_function_privilege('anon', 'delete_my_account()', 'execute') as d, has_function_privilege('anon', 'export_my_account_data()', 'execute') as e");
    expect(rows[0]).toEqual({ d: false, e: false });
  });
});
