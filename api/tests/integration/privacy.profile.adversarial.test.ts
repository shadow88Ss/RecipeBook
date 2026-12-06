// QA adversarial tests for privacy P2 (delete_my_profile(),
// 20261206120000_privacy_profile_deletion.sql), written independently of
// the author's privacy.profile.api.test.ts. Real migration chain, real RLS.
// TEST FIXTURES ONLY.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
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
const as = (account: string, ageSeconds?: number) => {
  const token = signTestToken(account, ageSeconds === undefined ? {} : { authenticatedAtSeconds: now() - ageSeconds });
  const auth = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);
  return {
    get: (path: string) => auth(request(app).get(path)),
    post: (path: string, body: unknown = {}) => auth(request(app).post(path)).send(body as object),
    del: (path: string, body: unknown = CONFIRM) => auth(request(app).delete(path)).send(body as object),
  };
};

const CONFIRM = { confirm: 'DELETE' };
const D1 = '2026-11-02';
// Account A gets two extra adult profiles; account B a second adult profile.
const A2 = 'b0b0b0b0-0000-4000-8000-0000000000c2';
const A3 = 'b0b0b0b0-0000-4000-8000-0000000000c3';
const B2 = 'b0b0b0b0-0000-4000-8000-0000000000d2';

async function rowCounts(): Promise<Record<string, number>> {
  const { rows: tables } = await pool.query<{ t: string }>("select table_name as t from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1");
  const out: Record<string, number> = {};
  for (const { t } of tables) out[t] = Number((await pool.query<{ n: string }>(`select count(*) as n from ${t}`)).rows[0]?.n);
  return out;
}

/** A transaction-scoped session as `account` through the `authenticated` role. */
async function openSession(account: string | null, signedInSecondsAgo: number, role = 'authenticated'): Promise<PoolClient> {
  const client = await pool.connect();
  await client.query('begin');
  if (account) {
    await client.query("select set_config('request.jwt.claim.sub', $1, true)", [account]);
    await client.query("select set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: account, amr: [{ method: 'password', timestamp: now() - signedInSecondsAgo }] }),
    ]);
  }
  await client.query(`set local role ${role}`);
  return client;
}

async function callDelete(account: string | null, profile: string, signedInSecondsAgo = 10, role = 'authenticated'): Promise<{ code?: string } | null> {
  const client = await openSession(account, signedInSecondsAgo, role);
  try {
    await client.query('select delete_my_profile($1)', [profile]);
    return null;
  } catch (err) {
    return err as { code?: string };
  } finally {
    await client.query('rollback');
    client.release();
  }
}

beforeAll(async () => {
  pool = await rebuildTestDatabase('recipebook_api_test_privacy_profile_qa');
  await seedScenario(pool);
  await seedNutritionFixtures(pool);
  for (const [id, account] of [[A2, SEED.accountA], [A3, SEED.accountA], [B2, SEED.accountB]] as const) {
    await pool.query("insert into profile (id, account_id, display_name, is_child) values ($1, $2, 'QA adult', false)", [id, account]);
  }
  app = createApp({ profileRepository: new PgHarnessProfileRepository(pool), scopedDbFactory: new PgHarnessScopedDbFactory(pool), jwtSecret: TEST_JWT_SECRET, logger });
}, 120_000);

afterAll(async () => {
  await pool.end();
});

describe('QA: who may call delete_my_profile()', () => {
  it('anon cannot execute it; service_role (no auth.uid()) is refused as not authenticated', async () => {
    expect(await callDelete(null, A2, 10, 'anon')).toMatchObject({ code: '42501' });
    expect(await callDelete(null, A2, 10, 'service_role')).toMatchObject({ code: '42501' });
    expect(await callDelete(null, A2, 10, 'authenticated')).toMatchObject({ code: '42501' });
  });

  it("a stale session learns nothing: P0401 for its own, another account's, and an unknown profile alike", async () => {
    for (const target of [A2, SEED.profileB, SEED.profileChild, 'b0b0b0b0-0000-4000-8000-0000000000ee']) {
      expect(await callDelete(SEED.accountUnrelated, target, 3600), target).toMatchObject({ code: 'P0401' });
    }
  });

  it("another account's LAST adult profile answers P0404, not P0422 (the last-adult rule does not leak)", async () => {
    // Account B (fresh sign-in) against A's profile; an unrelated account against B's profile (B's own adult).
    expect(await callDelete(SEED.accountB, SEED.profileA)).toMatchObject({ code: 'P0404' });
    expect(await callDelete(SEED.accountUnrelated, SEED.profileB)).toMatchObject({ code: 'P0404' });
    const res = await as(SEED.accountUnrelated, 10).del(`/v1/profiles/${SEED.profileB}`);
    expect(res.status).toBe(404);
    expect(res.body.error.details).toBeUndefined();
  });

  it('a full_management grant holder on the child who is not the owning account cannot delete it (DB and API)', async () => {
    await pool.query(
      "insert into guardian_authorization (guardian_account_id, child_profile_id, authorization_scope, granted_by_account_id, consented_at) values ($1, $2, 'full_management', $3, now())",
      [SEED.accountB, SEED.profileChild, SEED.accountFullManagement],
    );
    const before = await rowCounts();
    expect(await callDelete(SEED.accountB, SEED.profileChild)).toMatchObject({ code: 'P0404' });
    const res = await as(SEED.accountB, 10).del(`/v1/profiles/${SEED.profileChild}`);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    expect(await rowCounts()).toEqual(before);
  });

  it('a full_management guardian grant over an ADULT profile gives no deletion right', async () => {
    const granted = await pool
      .query(
        "insert into guardian_authorization (guardian_account_id, child_profile_id, authorization_scope, granted_by_account_id, consented_at) values ($1, $2, 'full_management', $3, now())",
        [SEED.accountUnrelated, A3, SEED.accountA],
      )
      .then(() => true, () => false);
    expect(granted).toBe(true);
    const before = await rowCounts();
    expect(await callDelete(SEED.accountUnrelated, A3)).toMatchObject({ code: 'P0404' });
    const res = await as(SEED.accountUnrelated, 10).del(`/v1/profiles/${A3}`);
    expect([403, 404]).toContain(res.status);
    expect(await rowCounts()).toEqual(before);
    if (granted) await pool.query('delete from guardian_authorization where child_profile_id = $1', [A3]);
  });
});

describe("QA: other profiles' history is never rewritten", () => {
  let a2RecipeVersion = '';
  let a2Recipe = '';

  it("the schema itself refuses another profile's meal_item on A2's recipe (so no cross-profile meal history can exist to rewrite)", async () => {
    const recipe = await as(SEED.accountA).post(`/v1/profiles/${A2}/recipes`, {
      title: 'QA A2 recipe', servings: 1, ingredients: [{ text: '100 g rice', food_id: F.rice, quantity: 100, unit: 'g' }],
    });
    expect(recipe.status).toBe(201);
    a2Recipe = recipe.body.id;
    a2RecipeVersion = recipe.body.current_version.id;
    // Profile B logs a food meal; then try to point one item at A2's recipe version.
    const meal = await as(SEED.accountB).post(`/v1/profiles/${SEED.profileB}/meals`, {
      meal_type: 'lunch', logged_date: D1, local_timezone: 'Asia/Dubai', consumed_at: `${D1}T08:00:00Z`,
      items: [{ type: 'food', food_id: F.rice, quantity: 150, unit: 'g' }],
    });
    expect(meal.status).toBe(201);
    const viaApi = await as(SEED.accountB).post(`/v1/profiles/${SEED.profileB}/meals`, {
      meal_type: 'dinner', logged_date: D1, local_timezone: 'Asia/Dubai', consumed_at: `${D1}T12:00:00Z`,
      items: [{ type: 'recipe', recipe_id: a2Recipe, recipe_version_id: a2RecipeVersion, servings: 1 }],
    });
    expect(viaApi.status).toBeGreaterThanOrEqual(400);
    const err = await pool
      .query("update meal_item set food_id = null, unit = null, quantity = 1, recipe_version_id = $1 where meal_log_id = $2", [a2RecipeVersion, meal.body.id])
      .then(() => null, (e: { code?: string }) => e);
    expect(err).toMatchObject({ code: '23514' });
  });

  it("deleting A2 is refused (409, nothing changed) when B's planned meal uses A2's recipe version", async () => {
    const plan = await as(SEED.accountB).post(`/v1/profiles/${SEED.profileB}/meal-plans`, { name: 'QA', start_date: D1, end_date: D1, local_timezone: 'Asia/Dubai' });
    expect(plan.status).toBe(201);
    const day = await as(SEED.accountB).post(`/v1/profiles/${SEED.profileB}/meal-plans/${plan.body.id}/days`, { plan_date: D1 });
    const dayId = day.body.days[0].id;
    const pm = await as(SEED.accountB).post(`/v1/profiles/${SEED.profileB}/meal-plans/${plan.body.id}/days/${dayId}/meals`, {
      meal_type: 'lunch', position: 0, items: [{ type: 'food', food_id: F.rice, quantity: 150, unit: 'g' }],
    });
    expect(pm.status).toBe(201);
    // Point B's planned item at A2's recipe directly (the API should not allow it; if the DB does, delete must not rewrite it).
    const pointErr = await pool
      .query("update planned_meal_item set food_id = null, food_serving_id = null, unit = null, quantity = 1, recipe_id = $1, recipe_version_id = $2 where profile_id = $3", [a2Recipe, a2RecipeVersion, SEED.profileB])
      .then(() => null, (e: { code?: string; message?: string }) => e);
    // Either the schema refuses the cross-profile reference (check/trigger), or it exists and must block the deletion.
    if (pointErr) expect(pointErr.code, pointErr.message).toMatch(/^(23514|P0001|23503)$/);
    const pointed = pointErr === null;
    const before = await rowCounts();
    const res = await as(SEED.accountA, 10).del(`/v1/profiles/${A2}`);
    if (pointed) {
      expect(res.status).toBe(409);
      expect(await rowCounts()).toEqual(before);
      const { rows } = await pool.query('select recipe_version_id from planned_meal_item where profile_id = $1', [SEED.profileB]);
      expect(rows.every((r) => r.recipe_version_id === a2RecipeVersion)).toBe(true);
      // Undo the fixture by recreating B's plan state is not possible (no DELETE path); remove B's plan rows as owner.
      await pool.query('alter table planned_meal_item disable trigger user');
      await pool.query('delete from planned_meal_item where profile_id = $1', [SEED.profileB]);
      await pool.query('alter table planned_meal_item enable trigger user');
    } else {
      // The schema refused the cross-profile reference; the deletion goes through.
      expect(res.status).toBe(204);
    }
  });

  it('deletion succeeds once nothing foreign references A2, and leaves account-level and other-profile rows untouched', async () => {
    const exists = (await pool.query('select 1 from profile where id = $1', [A2])).rowCount;
    if (!exists) return; // already deleted by the previous case (schema refused the cross-profile reference)
    // Account-level recipe of A (no profile attribution) must survive.
    const before = await rowCounts();
    const res = await as(SEED.accountA, 10).del(`/v1/profiles/${A2}`);
    expect(res.status).toBe(204);
    const after = await rowCounts();
    expect(after.profile).toBe(before.profile! - 1);
    expect(after.audit_event).toBe(before.audit_event! + 1);
  });

  it("no row of another account changed: B's meal, weight and target history are identical before/after an A profile deletion", async () => {
    await as(SEED.accountB).post(`/v1/profiles/${SEED.profileB}/weight-measurements`, { measured_at: '2026-11-01T07:00:00.000Z', value_kg: 80 });
    const snap = async () => {
      const out: Record<string, unknown[]> = {};
      for (const t of ['meal_log', 'meal_item', 'weight_measurement', 'nutrition_target', 'goal', 'recipe', 'recipe_version', 'planned_meal_item']) {
        const col = t === 'recipe' ? 'created_by_profile_id' : t === 'recipe_version' ? null : 'profile_id';
        const q = col
          ? `select * from ${t} where ${col} = any($1) order by id`
          : 'select rv.* from recipe_version rv join recipe r on r.id = rv.recipe_id where r.created_by_profile_id = any($1) order by rv.id';
        out[t] = (await pool.query(q, [[SEED.profileB, B2, SEED.profileA]])).rows;
      }
      out.audit_event = (await pool.query('select * from audit_event order by id')).rows;
      return out;
    };
    const before = await snap();
    const res = await as(SEED.accountA, 10).del(`/v1/profiles/${A3}`);
    expect(res.status).toBe(204);
    const after = await snap();
    const { audit_event: auditAfter, ...restAfter } = after;
    const { audit_event: auditBefore, ...restBefore } = before;
    expect(restAfter).toEqual(restBefore);
    for (const row of auditBefore as Array<{ id: string }>) {
      expect((auditAfter as Array<{ id: string }>).find((r) => r.id === row.id)).toEqual(row);
    }
  });
});

describe('QA: last-adult rule under concurrency', () => {
  it('two concurrent deletions of the only two adult profiles of one account: exactly one succeeds, the other is P0422', async () => {
    // Account B has two adults: profileB and B2.
    const c1 = await openSession(SEED.accountB, 10);
    const c2 = await openSession(SEED.accountB, 10);
    try {
      await c1.query('select delete_my_profile($1)', [SEED.profileB]);
      // c2 must block on the account's profile row locks until c1 finishes.
      let c2Done = false;
      const second = c2.query('select delete_my_profile($1)', [B2]).then(
        () => { c2Done = true; return null; },
        (e: { code?: string }) => { c2Done = true; return e; },
      );
      await new Promise((r) => setTimeout(r, 500));
      expect(c2Done).toBe(false);
      await c1.query('commit');
      const err = await second;
      expect(err).toMatchObject({ code: 'P0422' });
      await c2.query('rollback');
    } finally {
      c1.release();
      c2.release();
    }
    const { rows } = await pool.query('select id from profile where account_id = $1 and not is_child', [SEED.accountB]);
    expect(rows.map((r) => r.id)).toEqual([B2]);
    // And B2 is now refused as the last adult.
    expect(await callDelete(SEED.accountB, B2)).toMatchObject({ code: 'P0422' });
  });
});
