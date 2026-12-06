// Privacy P2 integration tests — hard delete of ONE Profile
// (DELETE /v1/profiles/:profile_id → delete_my_profile(),
// 20261206120000_privacy_profile_deletion.sql), against the real migration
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
const UNKNOWN_PROFILE = 'b0b0b0b0-0000-4000-8000-0000000000ff';
const D1 = '2026-11-02';
const CONFIRM = { confirm: 'DELETE' };
const plans = (profile: string) => `/v1/profiles/${profile}/meal-plans`;

let a2RecipeId = '';
let a2RecipeVersionId = '';
let a2ImportJobId = '';
let a2UrlSourceId = '';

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

/** Runs one statement as `account` through the database role the API uses. */
async function asDbUser(account: string, signedInSecondsAgo: number, sql: string, params: unknown[]): Promise<unknown> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query("select set_config('request.jwt.claim.sub', $1, true)", [account]);
    await client.query("select set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: account, amr: [{ method: 'password', timestamp: now() - signedInSecondsAgo }] }),
    ]);
    await client.query('set local role authenticated');
    try {
      await client.query(sql, params);
      return null;
    } catch (err) {
      return err;
    }
  } finally {
    await client.query('rollback');
    client.release();
  }
}

/** A realistic history on account A's second adult Profile, across every feature area. */
async function buildHistoryForA2() {
  const A = as(SEED.accountA);
  expect((await A.post(`/v1/profiles/${PROFILE_A2}/goals`, { goal_type: 'maintenance' })).status).toBe(201);
  expect((await A.post(`/v1/profiles/${PROFILE_A2}/nutrition-targets`, { field_name: 'energy', value: 2000, unit: 'kcal' })).status).toBe(201);
  expect((await A.post(`/v1/profiles/${PROFILE_A2}/weight-measurements`, { measured_at: '2026-11-01T07:00:00.000Z', value_kg: 70 })).status).toBe(201);
  expect((await A.post(`/v1/profiles/${PROFILE_A2}/clinician-targets`, { field_name: 'protein', value: 120, unit: 'g' })).status).toBe(201);
  const recipe = await A.post(`/v1/profiles/${PROFILE_A2}/recipes`, { title: 'A2 rice bowl', servings: 1, ingredients: [{ text: '100 g rice', food_id: F.rice, quantity: 100, unit: 'g' }] });
  expect(recipe.status).toBe(201);
  a2RecipeId = recipe.body.id;
  a2RecipeVersionId = recipe.body.current_version.id;
  const recipeItem = { type: 'recipe', recipe_id: a2RecipeId, recipe_version_id: a2RecipeVersionId, servings: 1 };

  const meal = await A.post(`/v1/profiles/${PROFILE_A2}/meals`, {
    meal_type: 'lunch', logged_date: D1, local_timezone: 'Asia/Dubai', consumed_at: `${D1}T08:00:00Z`,
    items: [{ type: 'food', food_id: F.rice, quantity: 150, unit: 'g' }, recipeItem],
  });
  expect(meal.status).toBe(201);

  const plan = await A.post(plans(PROFILE_A2), { name: 'Week', start_date: D1, end_date: D1, local_timezone: 'Asia/Dubai' });
  expect(plan.status).toBe(201);
  const day = await A.post(`${plans(PROFILE_A2)}/${plan.body.id}/days`, { plan_date: D1 });
  const dayId = day.body.days[0].id;
  const pm = await A.post(`${plans(PROFILE_A2)}/${plan.body.id}/days/${dayId}/meals`, { meal_type: 'lunch', position: 0, items: [{ type: 'food', food_id: F.rice, quantity: 150, unit: 'g' }, recipeItem] });
  expect(pm.status, JSON.stringify(pm.body)).toBe(201);
  expect((await A.post(`${plans(PROFILE_A2)}/${plan.body.id}/confirm`)).status).toBe(200);
  const detail = await A.get(`${plans(PROFILE_A2)}/${plan.body.id}`);
  const [riceItem, recipePlanned] = detail.body.days[0].meals[0].items.map((i: { id: string }) => i.id);
  expect((await A.post(`${plans(PROFILE_A2)}/${plan.body.id}/items/${riceItem}/actual-links`, { meal_item_id: meal.body.items[0].id, relationship_type: 'same_item' })).status).toBe(201);
  expect((await A.post(`${plans(PROFILE_A2)}/${plan.body.id}/items/${recipePlanned}/skip`, { reason: 'ate out' })).status).toBe(201);

  const list = await A.post(`${plans(PROFILE_A2)}/${plan.body.id}/grocery-lists`);
  expect(list.status).toBe(201);
  const lists = `/v1/profiles/${PROFILE_A2}/grocery-lists/${list.body.id}`;
  const firstItem = list.body.items[0].id;
  expect((await A.post(`${lists}/items/${firstItem}/already-have`, { quantity: 10, unit: 'g' })).status).toBe(201);
  expect((await A.post(`${lists}/items/${firstItem}/purchases`, { quantity: 100, unit: 'g' })).status).toBe(201);
  expect((await A.post(`${lists}/manual-items`, { name: 'Coffee beans', quantity: 250, unit: 'g' })).status).toBe(201);

  // Raw imported content requested under A2 (33 §4: purged with the profile).
  const src = await pool.query<{ id: string }>(
    "insert into url_source (canonical_url, original_url, source_provider) values ('https://example.test/a2', 'https://example.test/a2', 'web') returning id",
  );
  a2UrlSourceId = src.rows[0]!.id;
  const job = await pool.query<{ id: string }>(
    "insert into import_job (url_source_id, idempotency_key, trigger_type, requested_by_account_id, requested_by_profile_id) values ($1, 'privacy-p2-a2', 'initial_import', $2, $3) returning id",
    [a2UrlSourceId, SEED.accountA, PROFILE_A2],
  );
  a2ImportJobId = job.rows[0]!.id;
  await pool.query("insert into raw_content (import_job_id, url_source_id, content_type, storage_reference, fetched_at) values ($1, $2, 'html', 'test://a2', now())", [a2ImportJobId, a2UrlSourceId]);

  // An audit row about A2, which must survive its deletion.
  await pool.query(
    "insert into audit_event (actor_account_id, actor_type, event_type, subject_type, subject_id, occurred_at) values ($1, 'user', 'privacy_p2_test', 'profile', $2, now())",
    [SEED.accountA, PROFILE_A2],
  );
}

beforeAll(async () => {
  pool = await rebuildTestDatabase('recipebook_api_test_privacy_profile');
  await seedScenario(pool);
  await seedNutritionFixtures(pool);
  await pool.query("insert into profile (id, account_id, display_name, is_child) values ($1, $2, 'Profile A2', false)", [PROFILE_A2, SEED.accountA]);
  app = createApp({ profileRepository: new PgHarnessProfileRepository(pool), scopedDbFactory: new PgHarnessScopedDbFactory(pool), jwtSecret: TEST_JWT_SECRET, logger });

  // Account A's first profile and account B have their own history, which must survive.
  const A = as(SEED.accountA);
  expect((await A.post(`/v1/profiles/${SEED.profileA}/goals`, { goal_type: 'maintenance' })).status).toBe(201);
  expect((await A.post(`/v1/profiles/${SEED.profileA}/weight-measurements`, { measured_at: '2026-11-01T07:00:00.000Z', value_kg: 71 })).status).toBe(201);
  const B = as(SEED.accountB);
  expect((await B.post(`/v1/profiles/${SEED.profileB}/nutrition-targets`, { field_name: 'energy', value: 2500, unit: 'kcal' })).status).toBe(201);
  expect((await B.post(`/v1/profiles/${SEED.profileB}/weight-measurements`, { measured_at: '2026-11-01T07:00:00.000Z', value_kg: 80 })).status).toBe(201);

  await buildHistoryForA2();
}, 120_000);

afterAll(async () => {
  await pool.end();
});

describe('DELETE /v1/profiles/:profile_id — refusals change nothing', () => {
  it('needs sign-in and the explicit confirmation body', async () => {
    expect((await request(app).delete(`/v1/profiles/${PROFILE_A2}`).send(CONFIRM)).status).toBe(401);
    expect((await as(SEED.accountA, 10).del(`/v1/profiles/${PROFILE_A2}`)).status).toBe(400);
    expect((await as(SEED.accountA, 10).del(`/v1/profiles/${PROFILE_A2}`, { confirm: 'yes' })).status).toBe(400);
    expect((await as(SEED.accountA, 10).del('/v1/profiles/not-a-uuid', CONFIRM)).status).toBe(400);
  });

  it('needs a recent sign-in (no amr, or older than 5 minutes)', async () => {
    const before = await rowCounts();
    for (const session of [as(SEED.accountA), as(SEED.accountA, 301)]) {
      const res = await session.del(`/v1/profiles/${PROFILE_A2}`, CONFIRM);
      expect(res.status).toBe(403);
      expect(res.body.error.details).toEqual({ reason: 'reauthentication_required' });
    }
    // Before anything about the profile is checked: an unknown id answers the same.
    expect((await as(SEED.accountA, 600).del(`/v1/profiles/${UNKNOWN_PROFILE}`, CONFIRM)).status).toBe(403);
    expect(await rowCounts()).toEqual(before);
  });

  it('stale sign-in is refused by the database function itself (P0401)', async () => {
    const err = await asDbUser(SEED.accountA, 3600, 'select delete_my_profile($1)', [PROFILE_A2]);
    expect(err).toMatchObject({ code: 'P0401' });
    expect((await pool.query('select 1 from profile where id = $1', [PROFILE_A2])).rowCount).toBe(1);
  });

  it("a non-owner gets the same 404 as for a profile that does not exist", async () => {
    const before = await rowCounts();
    for (const [account, profile] of [
      [SEED.accountB, PROFILE_A2],
      [SEED.accountUnrelated, SEED.profileA],
      [SEED.accountA, SEED.profileB],
      [SEED.accountA, SEED.profileChild],
      [SEED.accountA, UNKNOWN_PROFILE],
    ] as const) {
      const res = await as(account, 10).del(`/v1/profiles/${profile}`, CONFIRM);
      expect(res.status, `${account} → ${profile}`).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(res.body.error.message).toBe('Profile not found.');
    }
    expect(await asDbUser(SEED.accountB, 10, 'select delete_my_profile($1)', [PROFILE_A2])).toMatchObject({ code: 'P0404' });
    expect(await rowCounts()).toEqual(before);
  });

  it('a guardian-grant holder cannot delete the child, whatever the scope (owner only)', async () => {
    // A full_management grant to an account that does not own the child.
    await pool.query(
      "insert into guardian_authorization (guardian_account_id, child_profile_id, authorization_scope, granted_by_account_id, consented_at) values ($1, $2, 'full_management', $3, now())",
      [SEED.accountUnrelated, SEED.profileChild, SEED.accountFullManagement],
    );
    const before = await rowCounts();
    for (const guardian of [SEED.accountUnrelated, SEED.accountViewOnly, SEED.accountPediatric]) {
      const res = await as(guardian, 10).del(`/v1/profiles/${SEED.profileChild}`, CONFIRM);
      expect(res.status, guardian).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
      expect(await asDbUser(guardian, 10, 'select delete_my_profile($1)', [SEED.profileChild])).toMatchObject({ code: 'P0404' });
    }
    // A revoked grant gives no access at all: the non-disclosing 404.
    expect((await as(SEED.accountRevoked, 10).del(`/v1/profiles/${SEED.profileChild}`, CONFIRM)).status).toBe(404);
    expect(await rowCounts()).toEqual(before);
  });

  it("refuses the account's only adult profile: account deletion is the way to remove it", async () => {
    const before = await rowCounts();
    const res = await as(SEED.accountB, 10).del(`/v1/profiles/${SEED.profileB}`, CONFIRM);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('UNPROCESSABLE');
    expect(res.body.error.details).toEqual({ reason: 'use_account_deletion' });
    expect(await asDbUser(SEED.accountB, 10, 'select delete_my_profile($1)', [SEED.profileB])).toMatchObject({ code: 'P0422' });
    expect(await rowCounts()).toEqual(before);
  });

  it("refuses, and rolls back completely, when another account's history uses a record of the profile", async () => {
    // B personalized A2's recipe: that is B's record.
    await pool.query("insert into recipe_personalized_variant (base_recipe_id, base_recipe_version_id, profile_id, adjustments_payload) values ($1, $2, $3, '{}')", [
      a2RecipeId, a2RecipeVersionId, SEED.profileB,
    ]);
    const before = await rowCounts();
    const res = await as(SEED.accountA, 10).del(`/v1/profiles/${PROFILE_A2}`, CONFIRM);
    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual({ reason: 'profile_has_shared_records' });
    expect(await asDbUser(SEED.accountA, 10, 'select delete_my_profile($1)', [PROFILE_A2])).toMatchObject({ code: 'P0409' });
    expect(await rowCounts()).toEqual(before);
    await pool.query('delete from recipe_personalized_variant where profile_id = $1', [SEED.profileB]);
  });

  it("refuses when another profile of the same account depends on the profile's recipe (its history is not rewritten)", async () => {
    // The API keeps recipe books per profile, so this is set up directly: a
    // variant on profile A of A2's recipe is profile A's record.
    await pool.query("insert into recipe_personalized_variant (base_recipe_id, base_recipe_version_id, profile_id, adjustments_payload) values ($1, $2, $3, '{}')", [
      a2RecipeId, a2RecipeVersionId, SEED.profileA,
    ]);
    const before = await rowCounts();
    const res = await as(SEED.accountA, 10).del(`/v1/profiles/${PROFILE_A2}`, CONFIRM);
    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual({ reason: 'profile_has_shared_records' });
    expect(await rowCounts()).toEqual(before);
    await pool.query('delete from recipe_personalized_variant where profile_id = $1', [SEED.profileA]);
  });
});

describe('DELETE /v1/profiles/:profile_id — hard delete', () => {
  it("hard-deletes an adult profile and all its data; the account's other profile and other accounts are untouched; audit rows kept", async () => {
    const keptA = await referencesTo([SEED.profileA]);
    const others = await referencesTo([SEED.accountB, SEED.profileB, SEED.accountFullManagement, SEED.profileChild, SEED.accountViewOnly]);
    const { rows: auditBefore } = await pool.query('select * from audit_event order by id');
    expect(Object.keys(await referencesTo([PROFILE_A2])).length).toBeGreaterThanOrEqual(10);

    const res = await as(SEED.accountA, 10).del(`/v1/profiles/${PROFILE_A2}`, CONFIRM);
    expect(res.status).toBe(204);
    expect(res.text).toBe('');

    expect(await referencesTo([PROFILE_A2])).toEqual({});
    expect((await pool.query('select 1 from recipe where id = $1', [a2RecipeId])).rowCount).toBe(0);
    expect((await pool.query('select 1 from recipe_version where recipe_id = $1', [a2RecipeId])).rowCount).toBe(0);
    expect((await pool.query('select 1 from import_job where id = $1', [a2ImportJobId])).rowCount).toBe(0);
    expect((await pool.query('select 1 from raw_content where import_job_id = $1', [a2ImportJobId])).rowCount).toBe(0);
    expect((await pool.query('select 1 from url_source where id = $1', [a2UrlSourceId])).rowCount).toBe(1);

    expect(await referencesTo([SEED.profileA])).toEqual(keptA);
    expect(await referencesTo([SEED.accountB, SEED.profileB, SEED.accountFullManagement, SEED.profileChild, SEED.accountViewOnly])).toEqual(others);
    expect((await pool.query('select 1 from account where id = $1', [SEED.accountA])).rowCount).toBe(1);

    // Every earlier audit row is unchanged; exactly one new row, with no health content.
    const { rows: auditAfter } = await pool.query('select * from audit_event order by id');
    const added = auditAfter.filter((r) => !auditBefore.some((b) => b.id === r.id));
    expect(auditAfter.filter((r) => auditBefore.some((b) => b.id === r.id))).toEqual(auditBefore);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      actor_account_id: SEED.accountA, actor_type: 'user', event_type: 'profile_deleted', subject_type: 'profile', subject_id: PROFILE_A2,
      event_payload: { profile_kind: 'adult' },
    });
    expect(auditAfter.some((r) => r.event_type === 'privacy_p2_test' && r.subject_id === PROFILE_A2)).toBe(true);

    const list = await as(SEED.accountA).get('/v1/profiles');
    expect(list.body.data.map((p: { id: string }) => p.id)).toEqual([SEED.profileA]);
    expect((await as(SEED.accountA).get(`/v1/profiles/${SEED.profileA}/weight-measurements`)).status).toBe(200);
  });

  it('a deleted profile is gone: deleting it again is 404, and the remaining adult profile is now refused', async () => {
    expect((await as(SEED.accountA, 10).del(`/v1/profiles/${PROFILE_A2}`, CONFIRM)).status).toBe(404);
    const res = await as(SEED.accountA, 10).del(`/v1/profiles/${SEED.profileA}`, CONFIRM);
    expect(res.status).toBe(422);
    expect(res.body.error.details).toEqual({ reason: 'use_account_deletion' });
  });

  it('the owning guardian deletes a child profile; every grant on it (including revoked) goes with it, the guardians stay', async () => {
    await pool.query('insert into child_profile_extension (profile_id) values ($1) on conflict do nothing', [SEED.profileChild]);
    const { rows: grants } = await pool.query('select guardian_account_id, revoked_at from guardian_authorization where child_profile_id = $1', [SEED.profileChild]);
    expect(grants.some((g) => g.revoked_at !== null)).toBe(true);
    expect(grants.length).toBeGreaterThanOrEqual(4);
    const others = await referencesTo([SEED.accountA, SEED.profileA, SEED.accountB, SEED.profileB]);

    const res = await as(SEED.accountFullManagement, 10).del(`/v1/profiles/${SEED.profileChild}`, CONFIRM);
    expect(res.status).toBe(204);

    expect(await referencesTo([SEED.profileChild])).toEqual({});
    expect((await pool.query('select 1 from guardian_authorization where child_profile_id = $1', [SEED.profileChild])).rowCount).toBe(0);
    for (const guardian of [SEED.accountFullManagement, SEED.accountViewOnly, SEED.accountPediatric, SEED.accountRevoked, SEED.accountUnrelated]) {
      expect((await pool.query('select 1 from account where id = $1', [guardian])).rowCount, guardian).toBe(1);
    }
    expect(await referencesTo([SEED.accountA, SEED.profileA, SEED.accountB, SEED.profileB])).toEqual(others);
    const { rows: audit } = await pool.query("select actor_account_id, event_payload from audit_event where event_type = 'profile_deleted' and subject_id = $1", [SEED.profileChild]);
    expect(audit).toEqual([{ actor_account_id: SEED.accountFullManagement, event_payload: { profile_kind: 'child' } }]);
    expect((await as(SEED.accountViewOnly).get(`/v1/profiles/${SEED.profileChild}`)).status).toBe(404);
  });

  it('is executable by authenticated callers only, never anon or public', async () => {
    const { rows } = await pool.query(
      "select has_function_privilege('anon', 'delete_my_profile(uuid)', 'execute') as anon, has_function_privilege('authenticated', 'delete_my_profile(uuid)', 'execute') as auth, (select prosecdef from pg_proc where proname = 'delete_my_profile') as definer, (select proconfig from pg_proc where proname = 'delete_my_profile') as config",
    );
    expect(rows[0]).toEqual({ anon: false, auth: true, definer: true, config: ['search_path=public'] });
  });
});
