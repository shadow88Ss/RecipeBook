// create_my_profile() (20261207120000_create_my_profile.sql) against the real
// migration chain and RLS, called the way PostgREST calls it: role
// `authenticated` with the request's JWT claims. TEST FIXTURES ONLY.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { rebuildTestDatabase } from '../helpers/testDb';
import { seedScenario, SEED } from '../helpers/seed';

let pool: Pool;

const now = () => Math.floor(Date.now() / 1000);
type DbError = { code?: string; message?: string };
type Args = { name: string | null; child: boolean | null; dob: string | null; consent: boolean | null; version?: string | null };

// Accounts with no seeded profile of their own (seed: only A, B and the child's creator own profiles).
const CAP_ACCOUNT = SEED.accountUnrelated;
const RACE_ACCOUNT = SEED.accountRevoked;
const ATOMIC_ACCOUNT = SEED.accountViewOnly;

/** Opens a transaction as `account` via `role`. signedInSecondsAgo null: no `amr` claim. */
async function openSession(account: string | null, signedInSecondsAgo: number | null = 10, role = 'authenticated'): Promise<PoolClient> {
  const client = await pool.connect();
  await client.query('begin');
  if (account) {
    await client.query("select set_config('request.jwt.claim.sub', $1, true)", [account]);
    const claims: Record<string, unknown> = { sub: account, role: 'authenticated' };
    if (signedInSecondsAgo !== null) claims.amr = [{ method: 'password', timestamp: now() - signedInSecondsAgo }];
    await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
  }
  await client.query(`set local role ${role}`);
  return client;
}

// D-022 (20261226120000): the 5-argument function; a child's consent text
// version defaults to CONSENT_V unless the case sets `version`.
const CONSENT_V = '2026-12-07';
const CALL = 'select create_my_profile($1, $2, $3::date, $4, $5) as id';
const params = (a: Args) => [a.name, a.child, a.dob, a.consent, a.version === undefined ? (a.child ? CONSENT_V : null) : a.version];

/** Calls create_my_profile and COMMITS on success; returns the new id or the error. */
async function create(account: string | null, a: Args, signedInSecondsAgo: number | null = 10, role = 'authenticated'): Promise<{ id?: string; err?: DbError }> {
  const client = await openSession(account, signedInSecondsAgo, role);
  try {
    const { rows } = await client.query<{ id: string }>(CALL, params(a));
    await client.query('commit');
    return { id: rows[0]!.id };
  } catch (err) {
    await client.query('rollback');
    return { err: err as DbError };
  } finally {
    client.release();
  }
}

async function rowCounts(): Promise<Record<string, number>> {
  const { rows: tables } = await pool.query<{ t: string }>("select table_name as t from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1");
  const out: Record<string, number> = {};
  for (const { t } of tables) out[t] = Number((await pool.query<{ n: string }>(`select count(*) as n from ${t}`)).rows[0]?.n);
  return out;
}

/** What `account` sees of a profile through RLS: the row's scope, or null if invisible. */
async function visibleScope(account: string, profileId: string): Promise<string | null> {
  const client = await openSession(account);
  try {
    const { rows } = await client.query<{ scope: string | null }>('select profile_access_scope(id) as scope from profile where id = $1', [profileId]);
    return rows[0]?.scope ?? null;
  } finally {
    await client.query('rollback');
    client.release();
  }
}

let today = '';
let eighteenYearsAgo = '';
let eighteenYearsAgoPlusOne = '';
let tomorrow = '';

beforeAll(async () => {
  pool = await rebuildTestDatabase('recipebook_api_test_profile_create_db');
  await seedScenario(pool);
  const { rows } = await pool.query<{ t: string; c: string; c1: string; tm: string }>(
    `select to_char(d, 'YYYY-MM-DD') as t,
            to_char((d - interval '18 years')::date, 'YYYY-MM-DD') as c,
            to_char((d - interval '18 years')::date + 1, 'YYYY-MM-DD') as c1,
            to_char(d + 1, 'YYYY-MM-DD') as tm
       from (select (now() at time zone 'UTC')::date as d) x`,
  );
  ({ t: today, c: eighteenYearsAgo, c1: eighteenYearsAgoPlusOne, tm: tomorrow } = rows[0]!);
}, 120_000);

afterAll(async () => {
  await pool.end();
});

describe('who may call create_my_profile()', () => {
  it('anon cannot execute it; service_role and a session without a subject are refused (42501)', async () => {
    const a: Args = { name: 'X', child: false, dob: null, consent: null };
    expect((await create(null, a, 10, 'anon')).err).toMatchObject({ code: '42501' });
    expect((await create(null, a, 10, 'service_role')).err).toMatchObject({ code: '42501' });
    expect((await create(null, a, 10, 'authenticated')).err).toMatchObject({ code: '42501' });
  });

  it('is SECURITY DEFINER with search_path pinned to public, pg_temp (F4, 20261207130000)', async () => {
    const { rows } = await pool.query<{ secdef: boolean; config: string[] }>(
      "select prosecdef as secdef, proconfig as config from pg_proc where oid = 'public.create_my_profile(text,boolean,date,boolean)'::regprocedure",
    );
    expect(rows[0]).toEqual({ secdef: true, config: ['search_path=public, pg_temp'] });
  });
});

describe('adult profile', () => {
  let adultId = '';

  it('is created without a recent sign-in and without a birth date; name trimmed; one audit row with the kind only', async () => {
    const before = await rowCounts();
    const res = await create(SEED.accountA, { name: '  Grandma  ', child: false, dob: null, consent: null }, 3600);
    expect(res.err).toBeUndefined();
    adultId = res.id!;
    const { rows } = await pool.query('select account_id, display_name, is_child, date_of_birth from profile where id = $1', [adultId]);
    expect(rows[0]).toEqual({ account_id: SEED.accountA, display_name: 'Grandma', is_child: false, date_of_birth: null });
    const { rows: audit } = await pool.query(
      "select actor_account_id, actor_type, subject_type, event_payload from audit_event where event_type = 'profile_created' and subject_id = $1",
      [adultId],
    );
    expect(audit).toEqual([{ actor_account_id: SEED.accountA, actor_type: 'user', subject_type: 'profile', event_payload: { profile_kind: 'adult' } }]);
    const after = await rowCounts();
    expect(after.profile).toBe(before.profile! + 1);
    expect(after.audit_event).toBe(before.audit_event! + 1);
    expect(after.guardian_authorization).toBe(before.guardian_authorization);
    expect(after.child_profile_extension).toBe(before.child_profile_extension);
  });

  it('is visible to its owner with full_management and invisible to every other account', async () => {
    expect(await visibleScope(SEED.accountA, adultId)).toBe('full_management');
    for (const other of [SEED.accountB, SEED.accountFullManagement, SEED.accountUnrelated]) {
      expect(await visibleScope(other, adultId), other).toBeNull();
    }
  });

  it('accepts p_guardian_consent false or null, and a birth date exactly 18 years ago', async () => {
    const res = await create(SEED.accountB, { name: 'Just eighteen', child: false, dob: eighteenYearsAgo, consent: false });
    expect(res.err).toBeUndefined();
    await pool.query('select 1'); // committed
  });

  it('refuses a birth date that makes the adult under 18 (P0422 adult_age_out_of_range), writing nothing', async () => {
    const before = await rowCounts();
    const res = await create(SEED.accountB, { name: 'Seventeen', child: false, dob: eighteenYearsAgoPlusOne, consent: null });
    expect(res.err).toMatchObject({ code: 'P0422', message: 'adult_age_out_of_range' });
    expect(await rowCounts()).toEqual(before);
  });

  it('can be deleted with delete_my_profile() (another adult profile remains)', async () => {
    const client = await openSession(SEED.accountA, 10);
    try {
      await client.query('select delete_my_profile($1)', [adultId]);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
    const { rows } = await pool.query('select count(*)::int as n from profile where id = $1', [adultId]);
    expect(rows[0]?.n).toBe(0);
  });
});

describe('child profile', () => {
  let childId = '';

  it('creates profile + self grant (full_management, consented now) + extension (workflow off) + audit row, atomically', async () => {
    const before = await rowCounts();
    const res = await create(SEED.accountA, { name: 'Sami', child: true, dob: '2019-03-01', consent: true }, 10);
    expect(res.err).toBeUndefined();
    childId = res.id!;
    const { rows: p } = await pool.query("select account_id, display_name, is_child, to_char(date_of_birth, 'YYYY-MM-DD') as dob from profile where id = $1", [childId]);
    expect(p[0]).toEqual({ account_id: SEED.accountA, display_name: 'Sami', is_child: true, dob: '2019-03-01' });
    const { rows: g } = await pool.query(
      `select guardian_account_id, granted_by_account_id, authorization_scope, revoked_at, revoked_by_account_id,
              abs(extract(epoch from consented_at - now())) < 60 as consented_recently
         from guardian_authorization where child_profile_id = $1`,
      [childId],
    );
    expect(g).toEqual([
      { guardian_account_id: SEED.accountA, granted_by_account_id: SEED.accountA, authorization_scope: 'full_management', revoked_at: null, revoked_by_account_id: null, consented_recently: true },
    ]);
    const { rows: e } = await pool.query('select guardian_pediatric_workflow_enabled from child_profile_extension where profile_id = $1', [childId]);
    expect(e).toEqual([{ guardian_pediatric_workflow_enabled: false }]);
    const { rows: audit } = await pool.query("select event_payload from audit_event where event_type = 'profile_created' and subject_id = $1", [childId]);
    expect(audit).toEqual([{ event_payload: { profile_kind: 'child' } }]);
    const after = await rowCounts();
    for (const t of ['profile', 'guardian_authorization', 'child_profile_extension', 'audit_event']) expect(after[t], t).toBe(before[t]! + 1);
  });

  it('is visible to its creator through the grant and invisible to every other account', async () => {
    expect(await visibleScope(SEED.accountA, childId)).toBe('full_management');
    for (const other of [SEED.accountB, SEED.accountFullManagement, SEED.accountViewOnly, SEED.accountUnrelated]) {
      expect(await visibleScope(other, childId), other).toBeNull();
    }
  });

  it('requires a recent sign-in (P0401) — stale or missing amr — and writes nothing', async () => {
    const before = await rowCounts();
    const a: Args = { name: 'Stale', child: true, dob: '2020-01-01', consent: true };
    expect((await create(SEED.accountA, a, 3600)).err).toMatchObject({ code: 'P0401', message: 'reauthentication_required' });
    expect((await create(SEED.accountA, a, null)).err).toMatchObject({ code: 'P0401' });
    expect(await rowCounts()).toEqual(before);
  });

  it('requires guardian consent = true (22023) and writes nothing', async () => {
    const before = await rowCounts();
    for (const consent of [false, null]) {
      expect((await create(SEED.accountA, { name: 'No consent', child: true, dob: '2020-01-01', consent })).err, String(consent)).toMatchObject({
        code: '22023',
        message: 'guardian_consent_required',
      });
    }
    expect(await rowCounts()).toEqual(before);
  });

  it('requires a birth date (22023) and an age under 18 on the creation date (P0422)', async () => {
    const before = await rowCounts();
    expect((await create(SEED.accountA, { name: 'No dob', child: true, dob: null, consent: true })).err).toMatchObject({ code: '22023', message: 'date_of_birth_required' });
    expect((await create(SEED.accountA, { name: 'Eighteen today', child: true, dob: eighteenYearsAgo, consent: true })).err).toMatchObject({
      code: 'P0422',
      message: 'child_age_out_of_range',
    });
    expect((await create(SEED.accountA, { name: 'Born tomorrow', child: true, dob: tomorrow, consent: true })).err).toMatchObject({ code: '22023', message: 'date_of_birth_in_future' });
    expect(await rowCounts()).toEqual(before);
    // 17 years and 364 days old, and born today, are children.
    for (const dob of [eighteenYearsAgoPlusOne, today]) {
      const res = await create(SEED.accountB, { name: `Child ${dob}`, child: true, dob, consent: true });
      expect(res.err, dob).toBeUndefined();
    }
  });

  it('can be deleted with delete_my_profile(), which removes its grant and extension', async () => {
    const client = await openSession(SEED.accountA, 10);
    try {
      await client.query('select delete_my_profile($1)', [childId]);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
    const { rows } = await pool.query(
      `select (select count(*) from profile where id = $1)::int as p,
              (select count(*) from guardian_authorization where child_profile_id = $1)::int as g,
              (select count(*) from child_profile_extension where profile_id = $1)::int as e,
              (select count(*) from audit_event where subject_id = $1)::int as a`,
      [childId],
    );
    expect(rows[0]).toEqual({ p: 0, g: 0, e: 0, a: 2 }); // created + deleted audit rows are kept
  });
});

describe('input validation (22023)', () => {
  it('refuses a missing kind, a blank / missing / over-long name, and consent on an adult; writes nothing', async () => {
    const before = await rowCounts();
    const cases: Array<[Args, string]> = [
      [{ name: 'X', child: null, dob: null, consent: null }, 'invalid_profile_kind'],
      [{ name: '   ', child: false, dob: null, consent: null }, 'invalid_display_name'],
      [{ name: null, child: false, dob: null, consent: null }, 'invalid_display_name'],
      [{ name: 'x'.repeat(201), child: false, dob: null, consent: null }, 'invalid_display_name'],
      [{ name: 'Adult', child: false, dob: null, consent: true }, 'guardian_consent_not_applicable'],
      [{ name: 'Adult', child: false, dob: tomorrow, consent: null }, 'date_of_birth_in_future'],
    ];
    for (const [a, message] of cases) {
      expect((await create(SEED.accountA, a)).err, message).toMatchObject({ code: '22023', message });
    }
    expect((await create(SEED.accountA, { name: 'x'.repeat(200), child: false, dob: null, consent: null })).err).toBeUndefined();
    const after = await rowCounts();
    expect(after.profile).toBe(before.profile! + 1); // only the 200-character name
  });
});

describe('D-022: the guardian consent text version (20261226120000)', () => {
  const grantOf = async (child: string) =>
    (await pool.query<{ v: string | null }>('select consent_text_version as v from guardian_authorization where child_profile_id = $1', [child])).rows;

  it('a child stores the version the guardian accepted on the bootstrap grant', async () => {
    const res = await create(SEED.accountB, { name: 'Versioned', child: true, dob: '2020-02-02', consent: true, version: '2026-12-01' });
    expect(res.err).toBeUndefined();
    expect(await grantOf(res.id!)).toEqual([{ v: '2026-12-01' }]);
  });

  it('a child without a version, or with a malformed one, is refused (22023) and nothing is written', async () => {
    const before = await rowCounts();
    expect((await create(SEED.accountB, { name: 'No version', child: true, dob: '2020-02-02', consent: true, version: null })).err).toMatchObject({ code: '22023', message: 'guardian_consent_version_required' });
    for (const bad of ['v1', '2026-12-1', '2026-12-01; drop', '']) {
      expect((await create(SEED.accountB, { name: 'Bad version', child: true, dob: '2020-02-02', consent: true, version: bad })).err, bad).toMatchObject({ code: '22023', message: 'invalid_guardian_consent_version' });
    }
    expect(await rowCounts()).toEqual(before);
  });

  it('an adult with a version is refused (guardian_consent_not_applicable)', async () => {
    expect((await create(SEED.accountB, { name: 'Adult v', child: false, dob: null, consent: null, version: '2026-12-01' })).err).toMatchObject({ code: '22023', message: 'guardian_consent_not_applicable' });
  });

  it('the old 4-argument function still creates adults but refuses a child (no consent without its text version)', async () => {
    const call4 = async (a: Args) => {
      const client = await openSession(SEED.accountB, 10);
      try {
        const { rows } = await client.query<{ id: string }>('select create_my_profile($1, $2, $3::date, $4) as id', [a.name, a.child, a.dob, a.consent]);
        await client.query('commit');
        return { id: rows[0]!.id, err: undefined };
      } catch (err) {
        await client.query('rollback');
        return { id: undefined, err: err as DbError };
      } finally {
        client.release();
      }
    };
    expect((await call4({ name: 'Adult via 4', child: false, dob: null, consent: null })).err).toBeUndefined();
    expect((await call4({ name: 'Child via 4', child: true, dob: '2020-02-02', consent: true })).err).toMatchObject({ code: '22023', message: 'guardian_consent_version_required' });
    const { rows } = await pool.query<{ secdef: boolean; config: string[] }>(
      "select prosecdef as secdef, proconfig as config from pg_proc where oid = 'public.create_my_profile(text,boolean,date,boolean,text)'::regprocedure",
    );
    expect(rows[0]).toEqual({ secdef: true, config: ['search_path=public, pg_temp'] });
  });

  it('the version is immutable after insert, even for the table owner', async () => {
    const res = await create(SEED.accountB, { name: 'Frozen', child: true, dob: '2021-01-01', consent: true, version: '2026-12-01' });
    await expect(pool.query("update guardian_authorization set consent_text_version = '2027-01-01' where child_profile_id = $1", [res.id])).rejects.toThrow(/only revoked_at\/revoked_by_account_id may be updated/);
    expect(await grantOf(res.id!)).toEqual([{ v: '2026-12-01' }]);
  });

  it('rows from before versioning keep NULL (history not rewritten); the CHECK allows NULL only or YYYY-MM-DD', async () => {
    const { rows } = await pool.query<{ n: number }>('select count(*)::int as n from guardian_authorization where child_profile_id = $1 and consent_text_version is null', [SEED.profileChild]);
    expect(rows[0]!.n).toBeGreaterThan(0);
    await expect(
      pool.query("insert into guardian_authorization (guardian_account_id, child_profile_id, authorization_scope, granted_by_account_id, consented_at, consent_text_version) values ($1, $2, 'view_only', $1, now(), 'latest')", [SEED.accountUnrelated, SEED.profileChild]),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('per-account cap (10 profiles)', () => {
  it('allows 10, then refuses the 11th adult and a child with P0422 profile_limit_reached', async () => {
    for (let i = 1; i <= 10; i += 1) {
      expect((await create(CAP_ACCOUNT, { name: `Member ${i}`, child: i % 2 === 0, dob: i % 2 === 0 ? '2015-05-05' : null, consent: i % 2 === 0 ? true : null })).err, `#${i}`).toBeUndefined();
    }
    const before = await rowCounts();
    expect((await create(CAP_ACCOUNT, { name: 'Eleventh', child: false, dob: null, consent: null })).err).toMatchObject({ code: 'P0422', message: 'profile_limit_reached' });
    expect((await create(CAP_ACCOUNT, { name: 'Eleventh child', child: true, dob: '2016-01-01', consent: true })).err).toMatchObject({ code: 'P0422', message: 'profile_limit_reached' });
    expect(await rowCounts()).toEqual(before);
    // Profiles of OTHER accounts (and children granted to this account by others) do not count against it.
    expect((await create(SEED.accountB, { name: 'B extra', child: false, dob: null, consent: null })).err).toBeUndefined();
  });

  it('two concurrent calls for the 10th place: one succeeds, the other waits on the lock and gets P0422', async () => {
    for (let i = 1; i <= 9; i += 1) {
      expect((await create(RACE_ACCOUNT, { name: `Racer ${i}`, child: false, dob: null, consent: null })).err).toBeUndefined();
    }
    const first = await openSession(RACE_ACCOUNT);
    const second = await openSession(RACE_ACCOUNT);
    try {
      await first.query(CALL, params({ name: 'Tenth A', child: false, dob: null, consent: null }));
      const secondCall = second.query(CALL, params({ name: 'Tenth B', child: false, dob: null, consent: null })).then(
        () => null,
        (e: DbError) => e,
      );
      // The second call is blocked on the advisory lock until the first commits.
      await new Promise((r) => setTimeout(r, 300));
      await first.query('commit');
      expect(await secondCall).toMatchObject({ code: 'P0422', message: 'profile_limit_reached' });
    } finally {
      await second.query('rollback');
      first.release();
      second.release();
    }
    const { rows } = await pool.query('select count(*)::int as n from profile where account_id = $1', [RACE_ACCOUNT]);
    expect(rows[0]?.n).toBe(10);
  });
});

describe('atomicity', () => {
  /** Installs a failing trigger on `table` (rolled back), then calls create_my_profile inside a savepoint. */
  async function accountCounts(client: PoolClient): Promise<Record<string, number>> {
    const { rows } = await client.query<Record<string, number>>(
      `select (select count(*) from profile where account_id = $1)::int as p,
              (select count(*) from guardian_authorization where granted_by_account_id = $1)::int as g,
              (select count(*) from child_profile_extension x join profile p on p.id = x.profile_id where p.account_id = $1)::int as e,
              (select count(*) from audit_event where actor_account_id = $1)::int as a`,
      [ATOMIC_ACCOUNT],
    );
    return rows[0]!;
  }

  async function createWithFailure(table: string, a: Args): Promise<{ err: DbError | null; before: Record<string, number>; after: Record<string, number> }> {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(`create function pg_temp.zz_fail() returns trigger language plpgsql as $f$ begin raise exception 'forced failure on %', tg_table_name; end $f$`);
      await client.query(`create trigger zz_fail before insert on ${table} for each row execute function pg_temp.zz_fail()`);
      const before = await accountCounts(client);
      await client.query('savepoint s');
      await client.query("select set_config('request.jwt.claim.sub', $1, true)", [ATOMIC_ACCOUNT]);
      await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: ATOMIC_ACCOUNT, amr: [{ method: 'password', timestamp: now() - 5 }] })]);
      await client.query('set local role authenticated');
      let err: DbError | null = null;
      try {
        await client.query(CALL, params(a));
      } catch (e) {
        err = e as DbError;
      }
      // Only an error that reached the caller rolls back. If the function ever
      // swallowed the failure, its partial rows stay visible to the count below.
      if (err) await client.query('rollback to savepoint s');
      await client.query('reset role');
      return { err, before, after: await accountCounts(client) };
    } finally {
      await client.query('rollback');
      client.release();
    }
  }

  const child: Args = { name: 'Atomic child', child: true, dob: '2018-08-08', consent: true };

  it('a failing grant insert leaves no profile behind', async () => {
    const { err, before, after } = await createWithFailure('guardian_authorization', child);
    expect(err?.message).toMatch(/forced failure on guardian_authorization/);
    expect(after).toEqual(before);
  });

  it('a failing extension insert leaves no profile or grant behind', async () => {
    const { err, before, after } = await createWithFailure('child_profile_extension', child);
    expect(err?.message).toMatch(/forced failure on child_profile_extension/);
    expect(after).toEqual(before);
  });

  it('a failing audit insert leaves nothing behind (adult and child)', async () => {
    for (const a of [child, { name: 'Atomic adult', child: false, dob: null, consent: null }]) {
      const { err, before, after } = await createWithFailure('audit_event', a);
      expect(err?.message).toMatch(/forced failure on audit_event/);
      expect(after).toEqual(before);
    }
  });
});
