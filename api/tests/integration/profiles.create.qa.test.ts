// QA (independent verification, 2026-12-07) — "Add a profile": cases the
// author's suites did not reach over HTTP. Real migration chain + RLS harness.
// TEST FIXTURES ONLY.

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import pino from 'pino';
import request from 'supertest';
import { createApp } from '../../src/app';
import { PgHarnessProfileRepository } from '../helpers/pgHarnessProfileRepository';
import { PgHarnessScopedDbFactory } from '../helpers/pgHarnessScopedDb';
import { rebuildTestDatabase } from '../helpers/testDb';
import { seedScenario, SEED } from '../helpers/seed';
import { signTestToken, TEST_JWT_SECRET } from '../helpers/jwt';

let pool: Pool;
let app: ReturnType<typeof createApp>;

const now = () => Math.floor(Date.now() / 1000);
const bearer = (account: string, ageSeconds?: number) =>
  `Bearer ${signTestToken(account, ageSeconds === undefined ? {} : { authenticatedAtSeconds: now() - ageSeconds })}`;
const post = (account: string, body: unknown, opts: { age?: number; key?: string } = {}) => {
  let r = request(app).post('/v1/profiles').set('Authorization', bearer(account, opts.age));
  if (opts.key) r = r.set('Idempotency-Key', opts.key);
  return r.send(body as object);
};

let childDob = '';
let eighteenYearsAgo = '';
let eighteenYearsAgoPlusOne = '';
let today = '';

const countOwned = async (account: string) =>
  Number((await pool.query<{ n: string }>('select count(*) as n from profile where account_id = $1', [account])).rows[0]?.n);

beforeAll(async () => {
  pool = await rebuildTestDatabase('recipebook_api_test_profiles_create_qa');
  await seedScenario(pool);
  app = createApp({
    profileRepository: new PgHarnessProfileRepository(pool),
    scopedDbFactory: new PgHarnessScopedDbFactory(pool),
    jwtSecret: TEST_JWT_SECRET,
    logger: pino({ level: 'silent' }),
  });
  const { rows } = await pool.query<{ child: string; c: string; c1: string; t: string }>(
    `select to_char((d - interval '8 years')::date, 'YYYY-MM-DD') as child,
            to_char((d - interval '18 years')::date, 'YYYY-MM-DD') as c,
            to_char((d - interval '18 years')::date + 1, 'YYYY-MM-DD') as c1,
            to_char(d, 'YYYY-MM-DD') as t
       from (select (now() at time zone 'UTC')::date as d) x`,
  );
  ({ child: childDob, c: eighteenYearsAgo, c1: eighteenYearsAgoPlusOne, t: today } = rows[0]!);
}, 120_000);

afterAll(async () => {
  await pool.end();
});

describe('QA: 18-year boundary over HTTP (child = under 18 on the UTC creation date)', () => {
  it('child born 18 years ago tomorrow (17y 364d) and born today: 201', async () => {
    for (const dob of [eighteenYearsAgoPlusOne, today]) {
      const res = await post(SEED.accountA, { kind: 'child', display_name: `QA child ${dob}`, date_of_birth: dob, guardian_consent: true, guardian_consent_version: '2026-12-07' }, { age: 10 });
      expect(res.status, `${dob} ${JSON.stringify(res.body)}`).toBe(201);
      expect(res.body.is_child).toBe(true);
    }
  });

  it('adult exactly 18 today: 201, and needs no recent sign-in', async () => {
    const res = await post(SEED.accountA, { kind: 'adult', display_name: 'QA adult 18', date_of_birth: eighteenYearsAgo });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.is_child).toBe(false);
  });

  it('child exactly 18 today: 422 child_age_out_of_range (checked before re-auth: stale session gets the age answer, not 403)', async () => {
    const res = await post(SEED.accountA, { kind: 'child', display_name: 'QA 18', date_of_birth: eighteenYearsAgo, guardian_consent: true, guardian_consent_version: '2026-12-07' });
    expect([res.status, res.body.error?.details]).toEqual([422, { reason: 'child_age_out_of_range' }]);
  });
});

describe('QA: consent', () => {
  it('child with guardian_consent false or a non-boolean is 400 and nothing is written', async () => {
    const before = await countOwned(SEED.accountA);
    for (const consent of [false, 'true', 1]) {
      const res = await post(SEED.accountA, { kind: 'child', display_name: 'QA consent', date_of_birth: childDob, guardian_consent: consent }, { age: 10 });
      expect(res.status, String(consent)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(await countOwned(SEED.accountA)).toBe(before);
  });

  it('adult with guardian_consent false is 400 (must be absent)', async () => {
    const res = await post(SEED.accountA, { kind: 'adult', display_name: 'QA adult consent false', guardian_consent: false });
    expect(res.status).toBe(400);
  });
});

describe('QA: impossible calendar dates never reach the database as a 500', () => {
  // D-014 (fixed): Date.parse('2023-02-30') is a valid timestamp in V8 (rolls
  // over to 2 March), so the schema's calendar check let it through and
  // Postgres refused the cast (22008, unmapped) -> 500. Now the schema
  // rejects it (400 invalid_date_of_birth) and 22008/22007 map to 400.
  it('2023-02-30 / 2023-04-31 on POST (child and adult) are a 400, not a 500; nothing written', async () => {
    const before = await countOwned(SEED.accountA);
    for (const dob of ['2023-02-30', '2023-04-31', '1980-02-30']) {
      const child = dob.startsWith('2023');
      const body = child ? { kind: 'child', display_name: 'QA bad date', date_of_birth: dob, guardian_consent: true, guardian_consent_version: '2026-12-07' } : { kind: 'adult', display_name: 'QA bad date', date_of_birth: dob };
      const res = await post(SEED.accountA, body, { age: 10 });
      expect(res.status, `${dob} ${JSON.stringify(res.body)}`).toBe(400);
      expect(res.body.error.details.reason).toBe('invalid_date_of_birth');
    }
    expect(await countOwned(SEED.accountA)).toBe(before);
  });

  it('2023-02-30 on PATCH date_of_birth is a 400, not a 500', async () => {
    const res = await request(app).patch(`/v1/profiles/${SEED.profileChild}`).set('Authorization', bearer(SEED.accountFullManagement)).send({ date_of_birth: '2023-02-30' });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body.error.details.reason).toBe('invalid_date_of_birth');
  });
});

describe('QA: cross-account isolation of a newly added profile', () => {
  let adultId = '';
  let childId = '';

  beforeAll(async () => {
    adultId = (await post(SEED.accountB, { kind: 'adult', display_name: 'QA B adult' })).body.id;
    childId = (await post(SEED.accountB, { kind: 'child', display_name: 'QA B child', date_of_birth: childDob, guardian_consent: true, guardian_consent_version: '2026-12-07' }, { age: 10 })).body.id;
    expect(adultId).toBeTruthy();
    expect(childId).toBeTruthy();
  });

  it('no other account (including guardians of other children) can read, PATCH or DELETE them: 404', async () => {
    const others = [SEED.accountA, SEED.accountFullManagement, SEED.accountViewOnly, SEED.accountPediatric, SEED.accountUnrelated];
    for (const account of others) {
      for (const id of [adultId, childId]) {
        const auth = bearer(account, 10);
        expect((await request(app).get(`/v1/profiles/${id}`).set('Authorization', auth)).status, `${account} GET`).toBe(404);
        expect((await request(app).patch(`/v1/profiles/${id}`).set('Authorization', auth).send({ display_name: 'hijack' })).status, `${account} PATCH`).toBe(404);
        expect((await request(app).delete(`/v1/profiles/${id}`).set('Authorization', auth).send({ confirm: 'DELETE' })).status, `${account} DELETE`).toBe(404);
      }
    }
    const { rows } = await pool.query('select display_name from profile where id = any($1) order by display_name', [[adultId, childId]]);
    expect(rows.map((r) => r.display_name)).toEqual(['QA B adult', 'QA B child']);
  });

  it('the only grant on the new child is the creator self-grant', async () => {
    const { rows } = await pool.query('select guardian_account_id from guardian_authorization where child_profile_id = $1', [childId]);
    expect(rows).toEqual([{ guardian_account_id: SEED.accountB }]);
  });

  it('the creator can delete the new child via the existing DELETE flow (recent sign-in), grant and extension go too', async () => {
    const stale = await request(app).delete(`/v1/profiles/${childId}`).set('Authorization', bearer(SEED.accountB)).send({ confirm: 'DELETE' });
    expect([stale.status, stale.body.error?.details?.reason]).toEqual([403, 'reauthentication_required']);
    const res = await request(app).delete(`/v1/profiles/${childId}`).set('Authorization', bearer(SEED.accountB, 10)).send({ confirm: 'DELETE' });
    expect(res.status, JSON.stringify(res.body)).toBe(204);
    const { rows } = await pool.query(
      `select (select count(*) from profile where id = $1)::int as p,
              (select count(*) from guardian_authorization where child_profile_id = $1)::int as g,
              (select count(*) from child_profile_extension where profile_id = $1)::int as e`,
      [childId],
    );
    expect(rows[0]).toEqual({ p: 0, g: 0, e: 0 });
  });
});

describe('QA: cap of 10 counts adults and children the Account owns, not children it only guards', () => {
  it('guardian of a seeded child (owns 0 profiles) can add 10; children count toward the cap; the 11th (adult or child) is 422', async () => {
    const acct = SEED.accountViewOnly; // guards SEED.profileChild (view_only) but owns no profile
    expect(await countOwned(acct)).toBe(0);
    for (let i = 1; i <= 10; i += 1) {
      const body = i % 2 ? { kind: 'adult', display_name: `QA cap ${i}` } : { kind: 'child', display_name: `QA cap ${i}`, date_of_birth: childDob, guardian_consent: true, guardian_consent_version: '2026-12-07' };
      const res = await post(acct, body, { age: 10 });
      expect(res.status, `${i} ${JSON.stringify(res.body)}`).toBe(201);
    }
    for (const body of [
      { kind: 'adult', display_name: 'QA cap 11' },
      { kind: 'child', display_name: 'QA cap 11c', date_of_birth: childDob, guardian_consent: true, guardian_consent_version: '2026-12-07' },
    ]) {
      const res = await post(acct, body, { age: 10 });
      expect([res.status, res.body.error?.details]).toEqual([422, { reason: 'profile_limit_reached' }]);
    }
    expect(await countOwned(acct)).toBe(10);
  });
});

describe('QA: idempotency', () => {
  it('concurrent requests with one key create exactly one profile; the others replay it or get 409 idempotency_request_in_progress', async () => {
    const key = `qa-concurrent-${randomUUID()}`;
    const body = { kind: 'adult', display_name: 'QA concurrent' };
    const before = await countOwned(SEED.accountPediatric);
    const results = await Promise.all(Array.from({ length: 5 }, () => post(SEED.accountPediatric, body, { key })));
    const created = results.filter((r) => r.status === 201);
    const busy = results.filter((r) => r.status === 409);
    expect(created.length + busy.length, JSON.stringify(results.map((r) => [r.status, r.body]))).toBe(5);
    expect(created.length).toBeGreaterThanOrEqual(1);
    expect(new Set(created.map((r) => r.body.id)).size).toBe(1);
    for (const r of busy) expect(r.body.error.details.reason).toBe('idempotency_request_in_progress');
    expect(await countOwned(SEED.accountPediatric)).toBe(before + 1);
    // After the first finished, the key replays the stored 201.
    const replay = await post(SEED.accountPediatric, body, { key });
    expect([replay.status, replay.body.id]).toEqual([201, created[0]!.body.id]);
  });

  it('a 422 is not stored: the same key with the same body gets the same 422 again, never a cached success', async () => {
    const key = `qa-422-${randomUUID()}`;
    const body = { kind: 'adult', display_name: 'QA young', date_of_birth: eighteenYearsAgoPlusOne };
    for (let i = 0; i < 2; i += 1) {
      const res = await post(SEED.accountRevoked, body, { key });
      expect([res.status, res.body.error?.details]).toEqual([422, { reason: 'adult_age_out_of_range' }]);
    }
  });

  it("a key replayed by another account never returns the first account's profile", async () => {
    const key = `qa-cross-${randomUUID()}`;
    const body = { kind: 'adult', display_name: 'QA same key' };
    const a = await post(SEED.accountRevoked, body, { key });
    const b = await post(SEED.accountUnrelated, body, { key });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.body.id).not.toBe(a.body.id);
    expect(b.body.account_id).toBe(SEED.accountUnrelated);
  });
});

describe('QA: D-013 PATCH by a full_management guardian who does not own the child', () => {
  it('a guarded (not owned) child cannot be made 18+ or have its DOB cleared; under-18 dates are accepted', async () => {
    const id = SEED.profileChild;
    const g = bearer(SEED.accountFullManagement);
    const old = await request(app).patch(`/v1/profiles/${id}`).set('Authorization', g).send({ date_of_birth: eighteenYearsAgo });
    expect([old.status, old.body.error?.details]).toEqual([422, { reason: 'child_age_out_of_range' }]);
    const cleared = await request(app).patch(`/v1/profiles/${id}`).set('Authorization', g).send({ date_of_birth: null });
    expect([cleared.status, cleared.body.error?.details]).toEqual([400, { reason: 'date_of_birth_required' }]);
    const pediatric = await request(app).patch(`/v1/profiles/${id}`).set('Authorization', bearer(SEED.accountPediatric)).send({ date_of_birth: eighteenYearsAgo });
    expect(pediatric.status).toBe(403);
    const { rows } = await pool.query("select to_char(date_of_birth, 'YYYY-MM-DD') as dob from profile where id = $1", [id]);
    expect(rows[0].dob).toBe('2018-06-01');
  });
});
