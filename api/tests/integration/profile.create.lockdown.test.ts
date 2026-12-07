// D-012 (docs/DEFECT_REGISTER.md): direct inserts into `profile` and
// `guardian_authorization` bypass the rules of create_my_profile()
// (20261207120000_create_my_profile.sql), and the bootstrap grant policy let
// a child Profile's creator grant ANOTHER account access to that child
// (33_Security_and_Privacy.md §2.5 limits bootstrap to a self-grant).
//
// These tests state the requirement. On the chain before 20261207120000 they
// fail (the reproduction); after it they pass. They also prove that sign-up
// provisioning (handle_new_auth_identity, a SECURITY DEFINER trigger on
// auth.identities) still creates the Account's first adult Profile with
// `authenticated` holding no INSERT on `profile`. TEST FIXTURES ONLY.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { rebuildTestDatabase } from '../helpers/testDb';
import { seedScenario, SEED } from '../helpers/seed';

let pool: Pool;

const now = () => Math.floor(Date.now() / 1000);

/** A transaction as `account` through PostgREST's `authenticated` role (fresh sign-in). Always rolled back. */
async function asAccount<T>(account: string, fn: (c: PoolClient) => Promise<T>, before?: (c: PoolClient) => Promise<void>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    if (before) await before(client);
    await client.query("select set_config('request.jwt.claim.sub', $1, true)", [account]);
    await client.query("select set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: account, role: 'authenticated', amr: [{ method: 'password', timestamp: now() - 5 }] }),
    ]);
    await client.query('set local role authenticated');
    return await fn(client);
  } finally {
    await client.query('rollback');
    client.release();
  }
}

/** The statement's error (SQLSTATE), or null if it succeeded. */
async function attempt(client: PoolClient, sql: string, params: unknown[]): Promise<{ code?: string; message?: string } | null> {
  await client.query('savepoint probe');
  try {
    await client.query(sql, params);
    await client.query('release savepoint probe');
    return null;
  } catch (err) {
    await client.query('rollback to savepoint probe');
    return err as { code?: string; message?: string };
  }
}

const INSERT_GRANT =
  "insert into guardian_authorization (guardian_account_id, child_profile_id, authorization_scope, granted_by_account_id, consented_at) values ($1, $2, 'full_management', $3, now())";

async function counts(): Promise<{ profile: number; grant: number; audit: number }> {
  const { rows } = await pool.query<{ p: string; g: string; a: string }>(
    'select (select count(*) from profile) as p, (select count(*) from guardian_authorization) as g, (select count(*) from audit_event) as a',
  );
  return { profile: Number(rows[0]?.p), grant: Number(rows[0]?.g), audit: Number(rows[0]?.a) };
}

beforeAll(async () => {
  pool = await rebuildTestDatabase('recipebook_api_test_profile_create_lockdown');
  await seedScenario(pool);
}, 120_000);

afterAll(async () => {
  await pool.end();
});

describe('D-012: no direct REST insert into profile or guardian_authorization', () => {
  it('a direct insert of a child profile (no consent, no grant, no audit, no age check) is denied', async () => {
    const before = await counts();
    const err = await asAccount(SEED.accountA, (c) =>
      attempt(c, "insert into profile (account_id, display_name, is_child, date_of_birth) values ($1, 'Direct child', true, '2020-01-01')", [SEED.accountA]),
    );
    expect(err).toMatchObject({ code: '42501' });
    expect(await counts()).toEqual(before);
  });

  it('a direct insert of an adult profile (no cap, no audit) is denied', async () => {
    const err = await asAccount(SEED.accountA, (c) =>
      attempt(c, "insert into profile (account_id, display_name, is_child) values ($1, 'Direct adult', false)", [SEED.accountA]),
    );
    expect(err).toMatchObject({ code: '42501' });
  });

  it("the child's creator cannot grant another account access to the child by direct insert", async () => {
    const before = await counts();
    // accountFullManagement created SEED.profileChild (seed); try to grant accountUnrelated.
    const err = await asAccount(SEED.accountFullManagement, (c) => attempt(c, INSERT_GRANT, [SEED.accountUnrelated, SEED.profileChild, SEED.accountFullManagement]));
    expect(err).toMatchObject({ code: '42501' });
    expect(await counts()).toEqual(before);
  });

  it('the creator cannot self-grant by direct insert either (creation goes through create_my_profile only)', async () => {
    // A fresh child owned by account A with no grant yet (inserted as the table owner, rolled back).
    const childId = 'b0b0b0b0-0000-4000-8000-00000000d120';
    const err = await asAccount(
      SEED.accountA,
      (c) => attempt(c, INSERT_GRANT, [SEED.accountA, childId, SEED.accountA]),
      async (c) => {
        await c.query("insert into profile (id, account_id, display_name, is_child, date_of_birth) values ($1, $2, 'Owner-made child', true, '2020-01-01')", [childId, SEED.accountA]);
      },
    );
    expect(err).toMatchObject({ code: '42501' });
  });

  it('privileges: authenticated holds no INSERT on profile or guardian_authorization; anon none at all', async () => {
    const { rows } = await pool.query<{ role: string; tbl: string; ok: boolean }>(
      `select r as role, t as tbl, has_table_privilege(r, t, 'INSERT') as ok
         from unnest(array['authenticated', 'anon']) r cross join unnest(array['public.profile', 'public.guardian_authorization']) t`,
    );
    expect(rows.filter((r) => r.ok)).toEqual([]);
  });
});

describe('D-012: the bootstrap policy itself requires a self-grant (defence in depth if INSERT is ever re-granted)', () => {
  const childId = 'b0b0b0b0-0000-4000-8000-00000000d121';
  // Temporarily re-grant INSERT inside the rolled-back transaction, so the policy is what decides.
  const regrant = async (c: PoolClient) => {
    await c.query('grant insert on guardian_authorization to authenticated');
    await c.query("insert into profile (id, account_id, display_name, is_child, date_of_birth) values ($1, $2, 'Policy child', true, '2020-01-01')", [childId, SEED.accountA]);
  };

  it('bootstrap naming another account as guardian is refused by RLS (42501)', async () => {
    const err = await asAccount(SEED.accountA, (c) => attempt(c, INSERT_GRANT, [SEED.accountB, childId, SEED.accountA]), regrant);
    expect(err).toMatchObject({ code: '42501' });
    expect(err?.message).toMatch(/row-level security/);
  });

  it('a genuine self-bootstrap still satisfies the policy', async () => {
    const err = await asAccount(SEED.accountA, (c) => attempt(c, INSERT_GRANT, [SEED.accountA, childId, SEED.accountA]), regrant);
    expect(err).toBeNull();
  });

  it('bootstrap by a non-creator, even naming itself, is refused', async () => {
    const err = await asAccount(SEED.accountB, (c) => attempt(c, INSERT_GRANT, [SEED.accountB, childId, SEED.accountB]), regrant);
    expect(err).toMatchObject({ code: '42501' });
  });
});

describe('sign-up provisioning still creates the first adult profile', () => {
  it('a new auth identity (inserted by a role with NO privilege on public tables) provisions account, identity and one adult profile', async () => {
    const userId = 'c0c0c0c0-0000-4000-8000-0000000000e1';
    const client = await pool.connect();
    try {
      await client.query('begin');
      // Stand-in for Supabase's auth admin role: may write auth.* only.
      await client.query('create role zz_lockdown_auth_admin_probe nologin');
      await client.query('grant usage on schema auth to zz_lockdown_auth_admin_probe');
      await client.query('grant insert on auth.users, auth.identities to zz_lockdown_auth_admin_probe');
      await client.query('set local role zz_lockdown_auth_admin_probe');
      await client.query("insert into auth.users (id, email) values ($1, 'new-user@example.com')", [userId]);
      await client.query("insert into auth.identities (user_id, provider, identity_data) values ($1, 'email', $2)", [userId, JSON.stringify({ sub: userId })]);
      // A second linked identity must not add a second profile.
      await client.query("insert into auth.identities (user_id, provider, identity_data) values ($1, 'google', $2)", [userId, JSON.stringify({ sub: 'google-sub-1' })]);
      await client.query('reset role');
      const { rows } = await client.query<{ a: string; i: string; p: string; adult: string; child: string }>(
        `select (select count(*) from account where id = $1) as a,
                (select count(*) from auth_identity where account_id = $1) as i,
                (select count(*) from profile where account_id = $1) as p,
                (select count(*) from profile where account_id = $1 and not is_child) as adult,
                (select count(*) from profile where account_id = $1 and is_child) as child`,
        [userId],
      );
      expect(rows[0]).toEqual({ a: '1', i: '2', p: '1', adult: '1', child: '0' });
      const { rows: priv } = await client.query<{ ok: boolean }>("select has_table_privilege('zz_lockdown_auth_admin_probe', 'public.profile', 'INSERT') as ok");
      expect(priv[0]?.ok).toBe(false);
    } finally {
      await client.query('rollback');
      client.release();
    }
  });

  it('the provisioning trigger function is SECURITY DEFINER with a pinned search_path', async () => {
    const { rows } = await pool.query<{ secdef: boolean; config: string[] }>(
      "select prosecdef as secdef, proconfig as config from pg_proc where oid = 'public.handle_new_auth_identity()'::regprocedure",
    );
    expect(rows[0]).toEqual({ secdef: true, config: ['search_path=public'] });
  });
});
