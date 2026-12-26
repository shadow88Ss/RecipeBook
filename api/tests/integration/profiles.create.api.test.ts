// "Add a profile" — POST /v1/profiles → create_my_profile()
// (20261207120000_create_my_profile.sql), against the real migration chain
// and RLS harness. Also D-013: PATCH may not clear a child's date of birth.
// TEST FIXTURES ONLY.

import { Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import pino from 'pino';
import request from 'supertest';
import { createApp } from '../../src/app';
import { profileDtoSchema } from '../../src/domain/profiles/profile.schemas';
import { PgHarnessProfileRepository } from '../helpers/pgHarnessProfileRepository';
import { PgHarnessScopedDbFactory } from '../helpers/pgHarnessScopedDb';
import { rebuildTestDatabase } from '../helpers/testDb';
import { seedScenario, SEED } from '../helpers/seed';
import { signTestToken, TEST_JWT_SECRET } from '../helpers/jwt';

let pool: Pool;
let app: ReturnType<typeof createApp>;
const logs: string[] = [];

const now = () => Math.floor(Date.now() / 1000);
/** A session whose last password sign-in was `ageSeconds` ago (undefined: no `amr`). */
const as = (account: string, ageSeconds?: number) => {
  const token = signTestToken(account, ageSeconds === undefined ? {} : { authenticatedAtSeconds: now() - ageSeconds });
  const auth = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);
  return {
    get: (path: string) => auth(request(app).get(path)),
    post: (path: string, body: unknown, headers: Record<string, string> = {}) => {
      let r = auth(request(app).post(path));
      for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
      return r.send(body as object);
    },
    patch: (path: string, body: unknown) => auth(request(app).patch(path)).send(body as object),
    del: (path: string, body: unknown) => auth(request(app).delete(path)).send(body as object),
  };
};

// Accounts with no seeded profile of their own (seed: only A, B and the child's creator own profiles).
const CAP_ACCOUNT = SEED.accountUnrelated;
const NAME_ADULT = 'Grandma Zainab';
const NAME_CHILD = 'Little Yusuf';

let childDob = '';
let adultDob = '';
let eighteenYearsAgo = '';
let eighteenYearsAgoPlusOne = '';
let tomorrow = '';

async function rowCounts(): Promise<Record<string, number>> {
  const { rows: tables } = await pool.query<{ t: string }>("select table_name as t from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1");
  const out: Record<string, number> = {};
  for (const { t } of tables) out[t] = Number((await pool.query<{ n: string }>(`select count(*) as n from ${t}`)).rows[0]?.n);
  return out;
}

beforeAll(async () => {
  pool = await rebuildTestDatabase('recipebook_api_test_profiles_create');
  await seedScenario(pool);
  const sink = new Writable({
    write(chunk, _enc, cb) {
      logs.push(String(chunk));
      cb();
    },
  });
  app = createApp({
    profileRepository: new PgHarnessProfileRepository(pool),
    scopedDbFactory: new PgHarnessScopedDbFactory(pool),
    jwtSecret: TEST_JWT_SECRET,
    logger: pino({ level: 'trace' }, sink),
  });
  const { rows } = await pool.query<{ child: string; adult: string; c: string; c1: string; tm: string }>(
    `select to_char((d - interval '8 years')::date, 'YYYY-MM-DD') as child,
            to_char((d - interval '40 years')::date, 'YYYY-MM-DD') as adult,
            to_char((d - interval '18 years')::date, 'YYYY-MM-DD') as c,
            to_char((d - interval '18 years')::date + 1, 'YYYY-MM-DD') as c1,
            to_char(d + 1, 'YYYY-MM-DD') as tm
       from (select (now() at time zone 'UTC')::date as d) x`,
  );
  ({ child: childDob, adult: adultDob, c: eighteenYearsAgo, c1: eighteenYearsAgoPlusOne, tm: tomorrow } = rows[0]!);
}, 120_000);

afterAll(async () => {
  await pool.end();
});

describe('POST /v1/profiles — adult', () => {
  let adultId = '';

  it('201 with the standard ProfileDto; no recent sign-in needed; listed by GET for the owner only', async () => {
    const res = await as(SEED.accountA).post('/v1/profiles', { kind: 'adult', display_name: `  ${NAME_ADULT}  `, date_of_birth: adultDob });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(profileDtoSchema.strict().parse(res.body)).toEqual({
      id: expect.any(String),
      account_id: SEED.accountA,
      display_name: NAME_ADULT,
      is_child: false,
      date_of_birth: adultDob,
      created_at: expect.any(String),
      access_scope: 'full_management',
    });
    adultId = res.body.id;

    const list = await as(SEED.accountA).get('/v1/profiles');
    expect(list.body.data.map((p: { id: string }) => p.id)).toContain(adultId);
    const one = await as(SEED.accountA).get(`/v1/profiles/${adultId}`);
    expect(one.body).toEqual(res.body);

    expect((await as(SEED.accountB).get(`/v1/profiles/${adultId}`)).status).toBe(404);
    const { rows } = await pool.query("select event_payload from audit_event where event_type = 'profile_created' and subject_id = $1", [adultId]);
    expect(rows).toEqual([{ event_payload: { profile_kind: 'adult' } }]);
  });

  it('accepts no date of birth (or null)', async () => {
    for (const body of [{ kind: 'adult', display_name: 'Uncle A' }, { kind: 'adult', display_name: 'Uncle B', date_of_birth: null }]) {
      const res = await as(SEED.accountA).post('/v1/profiles', body);
      expect(res.status).toBe(201);
      expect(res.body.date_of_birth).toBeNull();
    }
  });
});

describe('POST /v1/profiles — child', () => {
  let childId = '';

  it('201 with a recent sign-in: grant self/self/full_management with consent, extension off, audit row', async () => {
    const res = await as(SEED.accountA, 10).post('/v1/profiles', { kind: 'child', display_name: NAME_CHILD, date_of_birth: childDob, guardian_consent: true, guardian_consent_version: '2026-12-07' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(profileDtoSchema.strict().parse(res.body)).toMatchObject({
      account_id: SEED.accountA,
      display_name: NAME_CHILD,
      is_child: true,
      date_of_birth: childDob,
      access_scope: 'full_management',
    });
    childId = res.body.id;

    const grant = await pool.query(
      'select guardian_account_id, granted_by_account_id, authorization_scope, consented_at is not null as consented, consent_text_version, revoked_at from guardian_authorization where child_profile_id = $1',
      [childId],
    );
    // D-022: the consent text version the guardian accepted is on the grant.
    expect(grant.rows).toEqual([{ guardian_account_id: SEED.accountA, granted_by_account_id: SEED.accountA, authorization_scope: 'full_management', consented: true, consent_text_version: '2026-12-07', revoked_at: null }]);
    const ext = await pool.query('select guardian_pediatric_workflow_enabled from child_profile_extension where profile_id = $1', [childId]);
    expect(ext.rows).toEqual([{ guardian_pediatric_workflow_enabled: false }]);
    const audit = await pool.query("select event_payload from audit_event where event_type = 'profile_created' and subject_id = $1", [childId]);
    expect(audit.rows).toEqual([{ event_payload: { profile_kind: 'child' } }]);

    const list = await as(SEED.accountA).get('/v1/profiles');
    expect(list.body.data.map((p: { id: string }) => p.id)).toContain(childId);
  });

  it('another account cannot see the child (404, not listed)', async () => {
    for (const account of [SEED.accountB, SEED.accountUnrelated, SEED.accountFullManagement]) {
      expect((await as(account).get(`/v1/profiles/${childId}`)).status, account).toBe(404);
      const list = await as(account).get('/v1/profiles');
      expect(list.body.data.map((p: { id: string }) => p.id)).not.toContain(childId);
    }
  });

  it('without a recent sign-in: 403 reauthentication_required (same shape as DELETE) and nothing written', async () => {
    const before = await rowCounts();
    for (const session of [as(SEED.accountA), as(SEED.accountA, 301)]) {
      const res = await session.post('/v1/profiles', { kind: 'child', display_name: NAME_CHILD, date_of_birth: childDob, guardian_consent: true, guardian_consent_version: '2026-12-07' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
      expect(res.body.error.message).toBe('Please sign in again to continue.');
      expect(res.body.error.details).toEqual({ reason: 'reauthentication_required' });
    }
    expect(await rowCounts()).toEqual(before);
  });

  it('consent or date of birth missing: 400 and nothing written', async () => {
    const before = await rowCounts();
    const bodies = [
      { kind: 'child', display_name: NAME_CHILD, date_of_birth: childDob },
      { kind: 'child', display_name: NAME_CHILD, date_of_birth: childDob, guardian_consent: false },
      { kind: 'child', display_name: NAME_CHILD, guardian_consent: true, guardian_consent_version: '2026-12-07' },
      { kind: 'child', display_name: NAME_CHILD, date_of_birth: null, guardian_consent: true, guardian_consent_version: '2026-12-07' },
    ];
    for (const body of bodies) {
      const res = await as(SEED.accountA, 10).post('/v1/profiles', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(await rowCounts()).toEqual(before);
  });

  it('D-013: PATCH date_of_birth null on a child is a 400, not a 500; the date is kept', async () => {
    const res = await as(SEED.accountA).patch(`/v1/profiles/${childId}`, { date_of_birth: null });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details).toEqual({ reason: 'date_of_birth_required' });
    const { rows } = await pool.query("select to_char(date_of_birth, 'YYYY-MM-DD') as dob from profile where id = $1", [childId]);
    expect(rows[0].dob).toBe(childDob);
    // Clearing an adult's date of birth is still allowed.
    expect((await as(SEED.accountA).patch(`/v1/profiles/${SEED.profileA}`, { date_of_birth: null })).status).toBe(200);
  });

  it('the new child can be deleted by its creator (DELETE /v1/profiles/:id)', async () => {
    const res = await request(app)
      .delete(`/v1/profiles/${childId}`)
      .set('Authorization', `Bearer ${signTestToken(SEED.accountA, { authenticatedAtSeconds: now() - 10 })}`)
      .send({ confirm: 'DELETE' });
    expect(res.status).toBe(204);
    expect((await as(SEED.accountA).get(`/v1/profiles/${childId}`)).status).toBe(404);
  });
});

describe('POST /v1/profiles — age rules (422)', () => {
  it('a child must be under 18 today; an adult with a date of birth must be 18 or over; nothing written', async () => {
    const before = await rowCounts();
    const child = await as(SEED.accountA, 10).post('/v1/profiles', { kind: 'child', display_name: 'Too old', date_of_birth: eighteenYearsAgo, guardian_consent: true, guardian_consent_version: '2026-12-07' });
    expect(child.status).toBe(422);
    expect(child.body.error.code).toBe('UNPROCESSABLE');
    expect(child.body.error.details).toEqual({ reason: 'child_age_out_of_range' });

    const adult = await as(SEED.accountA).post('/v1/profiles', { kind: 'adult', display_name: 'Too young', date_of_birth: eighteenYearsAgoPlusOne });
    expect(adult.status).toBe(422);
    expect(adult.body.error.details).toEqual({ reason: 'adult_age_out_of_range' });
    expect(await rowCounts()).toEqual(before);
  });

  it('a future date of birth is a 400', async () => {
    const res = await as(SEED.accountA, 10).post('/v1/profiles', { kind: 'child', display_name: 'Future', date_of_birth: tomorrow, guardian_consent: true, guardian_consent_version: '2026-12-07' });
    expect(res.status).toBe(400);
  });
});

describe('POST /v1/profiles — cap, authentication, account', () => {
  it('the 11th profile on one account is refused with 422 profile_limit_reached', async () => {
    for (let i = 1; i <= 9; i += 1) {
      await pool.query("insert into profile (account_id, display_name, is_child) values ($1, $2, false)", [CAP_ACCOUNT, `Cap ${i}`]);
    }
    const tenth = await as(CAP_ACCOUNT).post('/v1/profiles', { kind: 'adult', display_name: 'Cap 10' });
    expect(tenth.status).toBe(201);
    const before = await rowCounts();
    const eleventh = await as(CAP_ACCOUNT).post('/v1/profiles', { kind: 'adult', display_name: 'Cap 11' });
    expect(eleventh.status).toBe(422);
    expect(eleventh.body.error.details).toEqual({ reason: 'profile_limit_reached' });
    expect(await rowCounts()).toEqual(before);
  });

  it('no token or a bad token: 401', async () => {
    const body = { kind: 'adult', display_name: 'Nobody' };
    expect((await request(app).post('/v1/profiles').send(body)).status).toBe(401);
    expect((await request(app).post('/v1/profiles').set('Authorization', 'Bearer not-a-jwt').send(body)).status).toBe(401);
  });

  it('a signed-in user with no Account row gets a safe 409, not a 500', async () => {
    const res = await as(randomUUID()).post('/v1/profiles', { kind: 'adult', display_name: 'Orphan' });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
    expect(res.body.error.details).toEqual({ reason: 'account_not_provisioned' });
    expect(JSON.stringify(res.body)).not.toMatch(/foreign key|account_id|Key \(/);
  });

  it('rejects client-set fields (strict body)', async () => {
    for (const extra of [{ account_id: SEED.accountB }, { is_child: true }, { authorization_scope: 'view_only' }]) {
      const res = await as(SEED.accountA).post('/v1/profiles', { kind: 'adult', display_name: 'Extra', ...extra });
      expect(res.status, JSON.stringify(extra)).toBe(400);
    }
  });
});

describe('POST /v1/profiles — Idempotency-Key', () => {
  it('a replay with the same key and body returns the first 201 and adds nothing; another body is 409', async () => {
    const key = `add-profile-${randomUUID()}`;
    const body = { kind: 'adult', display_name: 'Replay Aunt' };
    const first = await as(SEED.accountB).post('/v1/profiles', body, { 'Idempotency-Key': key });
    expect(first.status).toBe(201);
    const before = await rowCounts();
    const again = await as(SEED.accountB).post('/v1/profiles', body, { 'Idempotency-Key': key });
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect(await rowCounts()).toEqual(before);

    const other = await as(SEED.accountB).post('/v1/profiles', { kind: 'adult', display_name: 'Someone else' }, { 'Idempotency-Key': key });
    expect(other.status).toBe(409);
    expect(other.body.error.details.reason).toBe('idempotency_key_reused');
    expect(await rowCounts()).toEqual(before);

    // The same key from another account is that account's own request.
    const otherAccount = await as(SEED.accountA).post('/v1/profiles', body, { 'Idempotency-Key': key });
    expect(otherAccount.status).toBe(201);
    expect(otherAccount.body.id).not.toBe(first.body.id);
  });

  it('a refused child request (403) is not stored: the retry after signing in again succeeds once', async () => {
    const key = `add-child-${randomUUID()}`;
    const body = { kind: 'child', display_name: 'Retry Child', date_of_birth: childDob, guardian_consent: true, guardian_consent_version: '2026-12-07' };
    expect((await as(SEED.accountB).post('/v1/profiles', body, { 'Idempotency-Key': key })).status).toBe(403);
    const ok = await as(SEED.accountB, 5).post('/v1/profiles', body, { 'Idempotency-Key': key });
    expect(ok.status).toBe(201);
    const replay = await as(SEED.accountB, 5).post('/v1/profiles', body, { 'Idempotency-Key': key });
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(ok.body.id);
    const { rows } = await pool.query("select count(*)::int as n from profile where account_id = $1 and display_name = 'Retry Child'", [SEED.accountB]);
    expect(rows[0].n).toBe(1);
  });
});

describe('D-018: idempotency replay holds no personal data; key format', () => {
  it('a replay after the child Profile is deleted is 409 idempotency_resource_gone with none of its data', async () => {
    const key = `profile-${Date.now().toString(36)}-${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const name = 'Deleted Child D016';
    const body = { kind: 'child', display_name: name, date_of_birth: childDob, guardian_consent: true, guardian_consent_version: '2026-12-07' };
    const created = await as(SEED.accountB, 5).post('/v1/profiles', body, { 'Idempotency-Key': key });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    // While it exists, a replay re-reads the Profile as it is now.
    await as(SEED.accountB, 5).patch(`/v1/profiles/${created.body.id}`, { display_name: 'Renamed D016' });
    const live = await as(SEED.accountB, 5).post('/v1/profiles', body, { 'Idempotency-Key': key });
    expect(live.status).toBe(201);
    expect(live.body.id).toBe(created.body.id);
    expect(live.body.display_name).toBe('Renamed D016');

    const deleted = await as(SEED.accountB, 5).del(`/v1/profiles/${created.body.id}`, { confirm: 'DELETE' });
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(204);

    const before = await rowCounts();
    const replay = await as(SEED.accountB, 5).post('/v1/profiles', body, { 'Idempotency-Key': key });
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe('CONFLICT');
    expect(replay.body.error.details.reason).toBe('idempotency_resource_gone');
    const text = JSON.stringify(replay.body);
    for (const leaked of [created.body.id, name, 'Renamed D016', childDob]) expect(text).not.toContain(leaked);
    expect(await rowCounts()).toEqual(before); // and no new Profile was created
  });

  it('an invalid Idempotency-Key is 400 invalid_idempotency_key and creates nothing', async () => {
    const before = await rowCounts();
    for (const key of ['a'.repeat(256), 'has space', 'dots.not.allowed']) {
      const res = await as(SEED.accountB).post('/v1/profiles', { kind: 'adult', display_name: 'Bad Key' }, { 'Idempotency-Key': key });
      expect(res.status, key).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(res.body.error.details.reason).toBe('invalid_idempotency_key');
    }
    expect(await rowCounts()).toEqual(before);
    const ok = await as(SEED.accountB).post('/v1/profiles', { kind: 'adult', display_name: 'Max Key' }, { 'Idempotency-Key': 'k'.repeat(255) });
    expect(ok.status).toBe(201);
  });
});

describe('D-013: PATCH /v1/profiles/:id applies the same date-of-birth rules as create', () => {
  const dobOf = async (id: string) => (await pool.query("select to_char(date_of_birth, 'YYYY-MM-DD') as dob from profile where id = $1", [id])).rows[0].dob as string | null;
  const guardian = () => as(SEED.accountFullManagement);
  const child = SEED.profileChild; // seeded child, owned by accountFullManagement, DOB 2018-06-01

  it('child: 18 or over today is 422 child_age_out_of_range; nothing changes', async () => {
    const res = await guardian().patch(`/v1/profiles/${child}`, { date_of_birth: eighteenYearsAgo });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error.code).toBe('UNPROCESSABLE');
    expect(res.body.error.details).toEqual({ reason: 'child_age_out_of_range' });
    expect(await dobOf(child)).toBe('2018-06-01');
  });

  it('child: null is 400 date_of_birth_required; a future date is 400 date_of_birth_in_future', async () => {
    const cleared = await guardian().patch(`/v1/profiles/${child}`, { date_of_birth: null });
    expect([cleared.status, cleared.body.error.details]).toEqual([400, { reason: 'date_of_birth_required' }]);
    const future = await guardian().patch(`/v1/profiles/${child}`, { date_of_birth: tomorrow });
    expect(future.status).toBe(400);
    expect(future.body.error.details.reason).toBe('date_of_birth_in_future');
    expect(await dobOf(child)).toBe('2018-06-01');
  });

  it('child: a date making them under 18 is accepted; a name-only change is unaffected', async () => {
    const res = await guardian().patch(`/v1/profiles/${child}`, { date_of_birth: eighteenYearsAgoPlusOne });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.date_of_birth).toBe(eighteenYearsAgoPlusOne);
    expect((await guardian().patch(`/v1/profiles/${child}`, { date_of_birth: '2018-06-01' })).status).toBe(200);
    expect((await guardian().patch(`/v1/profiles/${child}`, { display_name: 'Child Profile' })).status).toBe(200);
  });

  it('adult: under 18 is 422 adult_age_out_of_range; 18 today, or null, is accepted', async () => {
    const young = await as(SEED.accountB).patch(`/v1/profiles/${SEED.profileB}`, { date_of_birth: eighteenYearsAgoPlusOne });
    expect([young.status, young.body.error?.details]).toEqual([422, { reason: 'adult_age_out_of_range' }]);
    expect(await dobOf(SEED.profileB)).toBeNull();
    const future = await as(SEED.accountB).patch(`/v1/profiles/${SEED.profileB}`, { date_of_birth: tomorrow });
    expect([future.status, future.body.error.details.reason]).toEqual([400, 'date_of_birth_in_future']);
    expect((await as(SEED.accountB).patch(`/v1/profiles/${SEED.profileB}`, { date_of_birth: eighteenYearsAgo })).status).toBe(200);
    expect((await as(SEED.accountB).patch(`/v1/profiles/${SEED.profileB}`, { date_of_birth: null })).status).toBe(200);
  });

  it('a view_only guardian still gets 403 before any date rule is applied', async () => {
    const res = await as(SEED.accountViewOnly).patch(`/v1/profiles/${child}`, { date_of_birth: eighteenYearsAgo });
    expect(res.status).toBe(403);
  });

  it('db-review 20261207130000 F2: an unchanged birth date is not re-checked (a child Profile whose holder has turned 18)', async () => {
    // Seeded as the table owner: INSERT has no age trigger; a child Profile
    // reaches 18 with time, and is_child is immutable.
    const grown = randomUUID();
    await pool.query("insert into profile (id, account_id, display_name, is_child, date_of_birth) values ($1, $2, 'Grown', true, '2000-01-01')", [grown, SEED.accountA]);
    await pool.query("insert into guardian_authorization (guardian_account_id, child_profile_id, authorization_scope, granted_by_account_id, consented_at) values ($1, $2, 'full_management', $1, now())", [SEED.accountA, grown]);
    // Repeating the stored date next to a new name (what an edit form sends): 200, name changed, date kept.
    const both = await as(SEED.accountA).patch(`/v1/profiles/${grown}`, { display_name: 'Grown up', date_of_birth: '2000-01-01' });
    expect(both.status, JSON.stringify(both.body)).toBe(200);
    expect(both.body).toMatchObject({ display_name: 'Grown up', date_of_birth: '2000-01-01' });
    // Only the unchanged date: 200, nothing written.
    const only = await as(SEED.accountA).patch(`/v1/profiles/${grown}`, { date_of_birth: '2000-01-01' });
    expect(only.status, JSON.stringify(only.body)).toBe(200);
    expect(only.body.display_name).toBe('Grown up');
    // A CHANGED date is still checked: another 18+ date is refused.
    const changed = await as(SEED.accountA).patch(`/v1/profiles/${grown}`, { date_of_birth: '2000-01-02' });
    expect([changed.status, changed.body.error?.details]).toEqual([422, { reason: 'child_age_out_of_range' }]);
    expect(await dobOf(grown)).toBe('2000-01-01');
  });

  it('D-022: a child needs the consent text version (YYYY-MM-DD); an adult may not send one; nothing written', async () => {
    const before = await rowCounts();
    const base = { kind: 'child', display_name: 'V', date_of_birth: childDob, guardian_consent: true };
    const missing = await as(SEED.accountA, 10).post('/v1/profiles', base);
    expect([missing.status, missing.body.error?.details?.reason]).toEqual([400, 'guardian_consent_version_required']);
    const bad = await as(SEED.accountA, 10).post('/v1/profiles', { ...base, guardian_consent_version: 'latest' });
    expect([bad.status, bad.body.error?.details?.reason]).toEqual([400, 'invalid_guardian_consent_version']);
    const adult = await as(SEED.accountA).post('/v1/profiles', { kind: 'adult', display_name: 'V', guardian_consent_version: '2026-12-07' });
    expect([adult.status, adult.body.error?.details?.reason]).toEqual([400, 'guardian_consent_not_applicable']);
    expect(await rowCounts()).toEqual(before);
  });

  it('PR #14 security M1/L1: only a server-listed consent text version is accepted; anything else is 400 with details.current_version; nothing written', async () => {
    const before = await rowCounts();
    const base = { kind: 'child', display_name: 'V', date_of_birth: childDob, guardian_consent: true };
    // Well-formed but not a text the app ever showed, an impossible date, and a non-string.
    for (const version of ['2026-12-26', '2099-01-01', '2026-13-45', '0000-00-00', 20261207, null, ['2026-12-07']]) {
      const res = await as(SEED.accountA, 10).post('/v1/profiles', { ...base, guardian_consent_version: version });
      expect([res.status, res.body.error?.code], JSON.stringify(version)).toEqual([400, 'VALIDATION_ERROR']);
      expect(res.body.error.details, JSON.stringify(version)).toMatchObject({ reason: 'invalid_guardian_consent_version', current_version: '2026-12-07' });
    }
    expect(await rowCounts()).toEqual(before);
    // The listed version is accepted and stored as sent: see the child creation case above (consent_text_version '2026-12-07').
  });

  it('POST carries the same reason codes on schema-level refusals', async () => {
    const future = await as(SEED.accountA, 10).post('/v1/profiles', { kind: 'child', display_name: 'F', date_of_birth: tomorrow, guardian_consent: true, guardian_consent_version: '2026-12-07' });
    expect(future.body.error.details.reason).toBe('date_of_birth_in_future');
    const noConsent = await as(SEED.accountA, 10).post('/v1/profiles', { kind: 'child', display_name: 'F', date_of_birth: childDob });
    expect(noConsent.body.error.details.reason).toBe('guardian_consent_required');
    const noDob = await as(SEED.accountA, 10).post('/v1/profiles', { kind: 'child', display_name: 'F', guardian_consent: true, guardian_consent_version: '2026-12-07' });
    expect(noDob.body.error.details.reason).toBe('date_of_birth_required');
    const adultConsent = await as(SEED.accountA).post('/v1/profiles', { kind: 'adult', display_name: 'F', guardian_consent: true, guardian_consent_version: '2026-12-07' });
    expect(adultConsent.body.error.details.reason).toBe('guardian_consent_not_applicable');
  });
});

describe('logging', () => {
  it('never logs a display name or a date of birth', () => {
    const all = logs.join('\n');
    expect(all.length).toBeGreaterThan(0);
    for (const secret of [NAME_ADULT, NAME_CHILD, childDob, adultDob, 'Replay Aunt', 'Retry Child']) {
      expect(all, secret).not.toContain(secret);
    }
  });
});
