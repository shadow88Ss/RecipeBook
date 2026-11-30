// Regression for DEFECT_REGISTER D-008: on a fresh Postgres cluster, parallel
// test files raced to create the cluster-wide Supabase roles and one failed
// with a duplicate pg_authid key. ensureClusterRoles must be safe when many
// connections call it at the same moment for roles that do not exist yet.
import { afterAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { ADMIN_URL, ensureClusterRoles } from '../helpers/testDb';

const suffix = `${process.pid}_${Date.now()}`;
const roles = [
  { name: `d008_a_${suffix}`, options: 'nologin noinherit' },
  { name: `d008_b_${suffix}`, options: 'nologin noinherit' },
];

async function withAdmin<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: ADMIN_URL });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

describe('ensureClusterRoles (D-008)', () => {
  afterAll(async () => {
    await withAdmin(async (c) => {
      for (const r of roles) await c.query(`drop role if exists ${r.name}`);
    });
  });

  it('creates missing roles exactly once when 8 connections race', async () => {
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => withAdmin((c) => ensureClusterRoles(c, roles))));
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    const found = await withAdmin((c) => c.query('select rolname from pg_roles where rolname = any($1) order by 1', [roles.map((r) => r.name)]));
    expect(found.rows.map((r) => r.rolname)).toEqual(roles.map((r) => r.name).sort());
  });

  it('rejects a role name that is not a plain identifier', async () => {
    await expect(withAdmin((c) => ensureClusterRoles(c, [{ name: 'x; drop role postgres', options: '' }]))).rejects.toThrow('bad role name');
  });
});
