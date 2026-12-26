// D-016, D-017 and the low findings F4/F5 (docs/DEFECT_REGISTER.md), fixed by
// supabase/migrations/20261207130000_profile_guardian_hardening.sql.
// Every case runs the way PostgREST runs a request: role `authenticated` with
// the request's JWT claims, in a transaction that is rolled back.
// On the chain without 20261207130000 the D-016 and D-017 cases fail (the
// reproduction); with it they pass. TEST FIXTURES ONLY.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { rebuildTestDatabase } from '../helpers/testDb';
import { seedScenario, SEED } from '../helpers/seed';

let pool: Pool;

const now = () => Math.floor(Date.now() / 1000);
type DbError = { code?: string; message?: string; constraint?: string };

/** A rolled-back transaction as `account` via `role`. signedInSecondsAgo null: no `amr` claim. */
async function asAccount<T>(
  account: string | null,
  fn: (c: PoolClient) => Promise<T>,
  opts: { signedInSecondsAgo?: number | null; role?: string; before?: (c: PoolClient) => Promise<void> } = {},
): Promise<T> {
  const { signedInSecondsAgo = 10, role = 'authenticated', before } = opts;
  const client = await pool.connect();
  try {
    await client.query('begin');
    if (before) await before(client);
    if (account) {
      await client.query("select set_config('request.jwt.claim.sub', $1, true)", [account]);
      const claims: Record<string, unknown> = { sub: account, role: 'authenticated' };
      if (signedInSecondsAgo !== null) claims.amr = [{ method: 'password', timestamp: now() - signedInSecondsAgo }];
      await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    }
    await client.query(`set local role ${role}`);
    return await fn(client);
  } finally {
    await client.query('rollback');
    client.release();
  }
}

/** The statement's error, or null if it succeeded (savepoint, so the transaction goes on). */
async function attempt(client: PoolClient, sql: string, params: unknown[] = []): Promise<DbError | null> {
  await client.query('savepoint probe');
  try {
    await client.query(sql, params);
    await client.query('release savepoint probe');
    return null;
  } catch (err) {
    await client.query('rollback to savepoint probe');
    return err as DbError;
  }
}

/** Grant UPDATE back inside the rolled-back transaction, so the trigger alone decides. */
const regrantUpdate = async (c: PoolClient) => {
  await c.query('grant update on guardian_authorization to authenticated');
};

type GrantRow = { id: string; revoked_at: Date | null; revoked_by_account_id: string | null };
async function grantOf(c: PoolClient | Pool, guardian: string): Promise<GrantRow> {
  const { rows } = await c.query<GrantRow>(
    'select id, revoked_at, revoked_by_account_id from guardian_authorization where guardian_account_id = $1 and child_profile_id = $2',
    [guardian, SEED.profileChild],
  );
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

let revokedBefore: GrantRow;
let today = '';
let tomorrow = '';
let fiveYearsAgo = '';
let eighteenYearsAgo = '';
let eighteenYearsAgoPlusOne = '';

beforeAll(async () => {
  pool = await rebuildTestDatabase('recipebook_api_test_profile_guardian_hardening');
  await seedScenario(pool);
  revokedBefore = await grantOf(pool, SEED.accountRevoked);
  const { rows } = await pool.query<{ t: string; tm: string; f: string; c: string; c1: string }>(
    `select to_char(d, 'YYYY-MM-DD') as t,
            to_char(d + 1, 'YYYY-MM-DD') as tm,
            to_char((d - interval '5 years')::date, 'YYYY-MM-DD') as f,
            to_char((d - interval '18 years')::date, 'YYYY-MM-DD') as c,
            to_char((d - interval '18 years')::date + 1, 'YYYY-MM-DD') as c1
       from (select (now() at time zone 'UTC')::date as d) x`,
  );
  ({ t: today, tm: tomorrow, f: fiveYearsAgo, c: eighteenYearsAgo, c1: eighteenYearsAgoPlusOne } = rows[0]!);
}, 120_000);

afterAll(async () => {
  await pool.end();
});

describe('D-016: a revoked guardian authorization cannot be un-revoked', () => {
  // The attack: keep revoked_by_account_id = self (so the old policy's WITH CHECK
  // and the CHECK constraint pass) and clear revoked_at.
  const UNREVOKE = 'update guardian_authorization set revoked_at = null where guardian_account_id = $1 and child_profile_id = $2';

  it('the revoked guardian cannot clear revoked_at by a direct REST update (no UPDATE privilege, 42501)', async () => {
    const err = await asAccount(SEED.accountRevoked, (c) => attempt(c, UNREVOKE, [SEED.accountRevoked, SEED.profileChild]));
    expect(err).toMatchObject({ code: '42501' });
    expect(await grantOf(pool, SEED.accountRevoked)).toEqual(revokedBefore);
  });

  it('an active guardian cannot revoke by a direct update either (only through the function)', async () => {
    const err = await asAccount(SEED.accountViewOnly, (c) =>
      attempt(c, 'update guardian_authorization set revoked_at = now(), revoked_by_account_id = $1 where guardian_account_id = $1', [SEED.accountViewOnly]),
    );
    expect(err).toMatchObject({ code: '42501' });
    expect((await grantOf(pool, SEED.accountViewOnly)).revoked_at).toBeNull();
  });

  it('defence in depth: with UPDATE re-granted, un-revoking or re-dating a revoked row is refused by the trigger', async () => {
    const res = await asAccount(
      SEED.accountRevoked,
      async (c) => ({
        unrevoke: await attempt(c, UNREVOKE, [SEED.accountRevoked, SEED.profileChild]),
        redate: await attempt(c, "update guardian_authorization set revoked_at = now() + interval '1 day' where guardian_account_id = $1", [SEED.accountRevoked]),
      }),
      { before: regrantUpdate },
    );
    expect(res.unrevoke).toMatchObject({ code: '23514', constraint: 'guardian_authorization_revoke_once', message: 'guardian_authorization_already_revoked' });
    expect(res.redate).toMatchObject({ code: '23514', constraint: 'guardian_authorization_revoke_once' });
  });

  it('defence in depth: the table owner (no auth.uid()) cannot un-revoke either', async () => {
    const client = await pool.connect();
    try {
      await client.query('begin');
      const err = await attempt(client, UNREVOKE, [SEED.accountRevoked, SEED.profileChild]);
      expect(err).toMatchObject({ code: '23514', constraint: 'guardian_authorization_revoke_once' });
    } finally {
      await client.query('rollback');
      client.release();
    }
  });

  it('defence in depth: a revocation sets revoked_at = now() and revoked_by = the caller, whatever was sent; no other update passes', async () => {
    const res = await asAccount(
      SEED.accountViewOnly,
      async (c) => {
        const byOnly = await attempt(c, 'update guardian_authorization set revoked_by_account_id = $1 where guardian_account_id = $1', [SEED.accountViewOnly]);
        const noop = await attempt(c, 'update guardian_authorization set revoked_at = null where guardian_account_id = $1', [SEED.accountViewOnly]);
        const forged = await attempt(
          c,
          "update guardian_authorization set revoked_at = '2000-01-01T00:00:00Z', revoked_by_account_id = $2 where guardian_account_id = $1",
          [SEED.accountViewOnly, SEED.accountFullManagement],
        );
        const { rows } = await c.query<{ by: string; recent: boolean }>(
          "select revoked_by_account_id as by, revoked_at > now() - interval '1 minute' as recent from guardian_authorization where guardian_account_id = $1",
          [SEED.accountViewOnly],
        );
        return { byOnly, noop, forged, row: rows[0] };
      },
      { before: regrantUpdate },
    );
    expect(res.byOnly).toMatchObject({ code: '23514', message: 'guardian_authorization_only_revocation_allowed' });
    expect(res.noop).toMatchObject({ code: '23514', message: 'guardian_authorization_only_revocation_allowed' });
    expect(res.forged).toBeNull();
    expect(res.row).toEqual({ by: SEED.accountViewOnly, recent: true });
  });
});

describe('D-016: revoke_my_guardian_authorization()', () => {
  const CALL = 'select revoke_my_guardian_authorization($1) as id';

  it('anon cannot execute it; a session without a subject is refused (42501)', async () => {
    expect(await asAccount(null, (c) => attempt(c, CALL, [SEED.profileChild]), { role: 'anon' })).toMatchObject({ code: '42501' });
    expect(await asAccount(null, (c) => attempt(c, CALL, [SEED.profileChild]))).toMatchObject({ code: '42501' });
  });

  it('needs a sign-in in the last 300 s (P0401); nothing changes and nothing is audited', async () => {
    const auditBefore = (await pool.query("select count(*)::int as n from audit_event where event_type = 'guardian_authorization_revoked'")).rows[0].n as number;
    for (const ago of [null, 3600]) {
      const err = await asAccount(SEED.accountViewOnly, (c) => attempt(c, CALL, [SEED.profileChild]), { signedInSecondsAgo: ago });
      expect(err, String(ago)).toMatchObject({ code: 'P0401', message: 'reauthentication_required' });
    }
    expect((await grantOf(pool, SEED.accountViewOnly)).revoked_at).toBeNull();
    expect((await pool.query("select count(*)::int as n from audit_event where event_type = 'guardian_authorization_revoked'")).rows[0].n).toBe(auditBefore);
  });

  it('no active grant of the caller on that child is P0404 (already revoked, unrelated account, unknown child)', async () => {
    expect(await asAccount(SEED.accountRevoked, (c) => attempt(c, CALL, [SEED.profileChild]))).toMatchObject({ code: 'P0404', message: 'guardian_authorization_not_found' });
    expect(await asAccount(SEED.accountUnrelated, (c) => attempt(c, CALL, [SEED.profileChild]))).toMatchObject({ code: 'P0404' });
    expect(await asAccount(SEED.accountViewOnly, (c) => attempt(c, CALL, ['b0b0b0b0-0000-4000-8000-0000000dead0']))).toMatchObject({ code: 'P0404' });
    expect(await grantOf(pool, SEED.accountRevoked)).toEqual(revokedBefore);
  });

  it("revokes only the caller's own grant, sets revoked_at/revoked_by server-side, writes one audit row, and access ends", async () => {
    const res = await asAccount(SEED.accountViewOnly, async (c) => {
      const { rows } = await c.query<{ id: string }>(CALL, [SEED.profileChild]);
      const id = rows[0]!.id;
      const scopeAfter = (await c.query<{ s: string | null }>('select profile_access_scope($1) as s', [SEED.profileChild])).rows[0]!.s;
      const again = await attempt(c, CALL, [SEED.profileChild]);
      await c.query('reset role');
      const grant = (
        await c.query(
          "select id, revoked_by_account_id, revoked_at > now() - interval '1 minute' as recent from guardian_authorization where guardian_account_id = $1 and child_profile_id = $2",
          [SEED.accountViewOnly, SEED.profileChild],
        )
      ).rows[0];
      const others = (
        await c.query<{ n: number }>('select count(*)::int as n from guardian_authorization where child_profile_id = $1 and guardian_account_id <> $2 and revoked_at is null', [
          SEED.profileChild,
          SEED.accountViewOnly,
        ])
      ).rows[0]!.n;
      const audit = (
        await c.query("select actor_account_id, actor_type, subject_type, subject_id, event_payload from audit_event where event_type = 'guardian_authorization_revoked'")
      ).rows;
      return { id, scopeAfter, again, grant, others, audit };
    });
    expect(res.grant).toEqual({ id: res.id, revoked_by_account_id: SEED.accountViewOnly, recent: true });
    expect(res.scopeAfter).toBeNull();
    expect(res.again).toMatchObject({ code: 'P0404' });
    expect(res.others).toBe(2); // full_management and pediatric grants untouched
    expect(res.audit).toEqual([
      { actor_account_id: SEED.accountViewOnly, actor_type: 'user', subject_type: 'guardian_authorization', subject_id: res.id, event_payload: { authorization_scope: 'view_only' } },
    ]);
  });

  it('is SECURITY DEFINER with search_path pinned to public, pg_temp', async () => {
    const { rows } = await pool.query("select prosecdef as secdef, proconfig as config from pg_proc where oid = 'public.revoke_my_guardian_authorization(uuid)'::regprocedure");
    expect(rows[0]).toEqual({ secdef: true, config: ['search_path=public, pg_temp'] });
  });
});

describe('D-017: direct UPDATE of date_of_birth follows the create_my_profile() rules', () => {
  const SET_DOB = 'update profile set date_of_birth = $2::date where id = $1';

  it('adult (owner, full_management): a 5-year-old birth date is P0422 adult_age_out_of_range; a future date is 22023', async () => {
    const res = await asAccount(SEED.accountA, async (c) => ({
      young: await attempt(c, SET_DOB, [SEED.profileA, fiveYearsAgo]),
      seventeen: await attempt(c, SET_DOB, [SEED.profileA, eighteenYearsAgoPlusOne]),
      future: await attempt(c, SET_DOB, [SEED.profileA, tomorrow]),
    }));
    expect(res.young).toMatchObject({ code: 'P0422', message: 'adult_age_out_of_range' });
    expect(res.seventeen).toMatchObject({ code: 'P0422', message: 'adult_age_out_of_range' });
    expect(res.future).toMatchObject({ code: '22023', message: 'date_of_birth_in_future' });
  });

  it('child (full_management guardian): 18+ is P0422 child_age_out_of_range; future and null are 22023', async () => {
    const res = await asAccount(SEED.accountFullManagement, async (c) => ({
      adult: await attempt(c, SET_DOB, [SEED.profileChild, eighteenYearsAgo]),
      future: await attempt(c, SET_DOB, [SEED.profileChild, tomorrow]),
      cleared: await attempt(c, SET_DOB, [SEED.profileChild, null]),
    }));
    expect(res.adult).toMatchObject({ code: 'P0422', message: 'child_age_out_of_range' });
    expect(res.future).toMatchObject({ code: '22023', message: 'date_of_birth_in_future' });
    expect(res.cleared).toMatchObject({ code: '22023', message: 'date_of_birth_required' });
    const { rows } = await pool.query("select to_char(date_of_birth, 'YYYY-MM-DD') as dob from profile where id = $1", [SEED.profileChild]);
    expect(rows[0]?.dob).toBe('2018-06-01');
  });

  it('valid edits still work: child under 18 (boundary), today; adult exactly 18, older, null; name-only edits', async () => {
    const child = await asAccount(SEED.accountFullManagement, async (c) => [
      await attempt(c, SET_DOB, [SEED.profileChild, eighteenYearsAgoPlusOne]),
      await attempt(c, SET_DOB, [SEED.profileChild, today]),
      await attempt(c, "update profile set display_name = 'Renamed child' where id = $1", [SEED.profileChild]),
    ]);
    expect(child).toEqual([null, null, null]);
    const adult = await asAccount(SEED.accountA, async (c) => [
      await attempt(c, SET_DOB, [SEED.profileA, eighteenYearsAgo]),
      await attempt(c, SET_DOB, [SEED.profileA, '1980-02-29']),
      await attempt(c, SET_DOB, [SEED.profileA, null]),
    ]);
    expect(adult).toEqual([null, null, null]);
  });

  it('an unchanged birth date never blocks an update (a child Profile whose holder has turned 18)', async () => {
    const grown = 'b0b0b0b0-0000-4000-8000-00000000d150';
    const res = await asAccount(
      SEED.accountA,
      async (c) => [
        await attempt(c, "update profile set display_name = 'Grown up' where id = $1", [grown]),
        await attempt(c, 'update profile set date_of_birth = date_of_birth where id = $1', [grown]),
      ],
      {
        before: async (c) => {
          await c.query("insert into profile (id, account_id, display_name, is_child, date_of_birth) values ($1, $2, 'Grown', true, '2000-01-01')", [grown, SEED.accountA]);
          await c.query("insert into guardian_authorization (guardian_account_id, child_profile_id, authorization_scope, granted_by_account_id, consented_at) values ($1, $2, 'full_management', $1, now())", [SEED.accountA, grown]);
        },
      },
    );
    expect(res).toEqual([null, null]);
  });
});

describe('F5: child_profile_extension is written only by create_my_profile()', () => {
  it('direct insert and update by the full_management guardian are refused (42501)', async () => {
    const res = await asAccount(SEED.accountFullManagement, async (c) => ({
      insert: await attempt(c, 'insert into child_profile_extension (profile_id, guardian_pediatric_workflow_enabled) values ($1, true)', [SEED.profileChild]),
      update: await attempt(c, 'update child_profile_extension set guardian_pediatric_workflow_enabled = true where profile_id = $1', [SEED.profileChild]),
    }));
    expect(res.insert).toMatchObject({ code: '42501' });
    expect(res.update).toMatchObject({ code: '42501' });
  });

  it('privileges: authenticated has only SELECT on child_profile_extension and guardian_authorization', async () => {
    const { rows } = await pool.query<{ tbl: string; p: string }>(
      `select t as tbl, p from unnest(array['public.child_profile_extension', 'public.guardian_authorization']) t
         cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p
        where has_table_privilege('authenticated', t, p) order by 1, 2`,
    );
    expect(rows).toEqual([
      { tbl: 'public.child_profile_extension', p: 'SELECT' },
      { tbl: 'public.guardian_authorization', p: 'SELECT' },
    ]);
  });
});

describe('F4: pinned search_path', () => {
  it('create_my_profile() and the new trigger functions use search_path = public, pg_temp', async () => {
    const { rows } = await pool.query<{ fn: string; config: string[] }>(
      `select p.proname as fn, p.proconfig as config from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname in ('create_my_profile', 'guardian_authorization_revoke_once', 'enforce_profile_date_of_birth') order by 1`,
    );
    expect(rows).toEqual([
      // Both signatures: the 4-argument one and D-022's 5-argument one (20261226120000).
      { fn: 'create_my_profile', config: ['search_path=public, pg_temp'] },
      { fn: 'create_my_profile', config: ['search_path=public, pg_temp'] },
      { fn: 'enforce_profile_date_of_birth', config: ['search_path=public, pg_temp'] },
      { fn: 'guardian_authorization_revoke_once', config: ['search_path=public, pg_temp'] },
    ]);
  });
});
