// QA reproduction for privacy P2 (docs/30_API.md §34, 33_Security_and_Privacy.md §4):
// "Only the Account that owns the Profile may delete it ... Guardian grants
// of any scope are not ownership", with step-up sign-in, the last-adult rule
// and an audit row. delete_my_profile() enforces all of that, but the
// `authenticated` role still holds DELETE on `profile` with policy
// `profile_delete_managed` (profile_access_scope(id) = 'full_management',
// 20260825121100_rls_account_auth_profile.sql), so any client can call the
// Supabase REST endpoint for `profile` directly and skip every rule.
//
// These tests state the REQUIREMENT. They FAIL until the direct DELETE path
// is closed (an RLS/grant change, which needs owner approval). TEST FIXTURES ONLY.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { rebuildTestDatabase } from '../helpers/testDb';
import { seedScenario, SEED } from '../helpers/seed';

let pool: Pool;

/** Runs `delete from profile where id = $1` as `account` through PostgREST's role, with a STALE sign-in; returns rows deleted (rolled back). */
async function directDelete(account: string, profileId: string): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query("select set_config('request.jwt.claim.sub', $1, true)", [account]);
    await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: account })]);
    await client.query('set local role authenticated');
    try {
      const res = await client.query('delete from profile where id = $1', [profileId]);
      return res.rowCount ?? 0;
    } catch {
      return 0;
    }
  } finally {
    await client.query('rollback');
    client.release();
  }
}

beforeAll(async () => {
  pool = await rebuildTestDatabase('recipebook_api_test_privacy_profile_direct');
  await seedScenario(pool);
  // A full_management grant on the child to an account that does NOT own it.
  await pool.query(
    "insert into guardian_authorization (guardian_account_id, child_profile_id, authorization_scope, granted_by_account_id, consented_at) values ($1, $2, 'full_management', $3, now())",
    [SEED.accountUnrelated, SEED.profileChild, SEED.accountFullManagement],
  );
}, 120_000);

afterAll(async () => {
  await pool.end();
});

describe('QA P2: profile deletion only through delete_my_profile()', () => {
  it('a non-owning full_management guardian cannot delete the child profile with a direct DELETE', async () => {
    expect(await directDelete(SEED.accountUnrelated, SEED.profileChild)).toBe(0);
  });

  it("the owner cannot delete the account's last adult profile with a direct DELETE (no step-up, no audit row)", async () => {
    expect(await directDelete(SEED.accountA, SEED.profileA)).toBe(0);
  });

  it('the owning guardian cannot bypass step-up re-authentication with a direct DELETE of the child', async () => {
    expect(await directDelete(SEED.accountFullManagement, SEED.profileChild)).toBe(0);
  });
});
