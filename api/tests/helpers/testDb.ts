// Integration-test-only: rebuilds a throwaway Postgres database from the
// real, already-approved Layer 1-3 migration chain plus the sandbox auth
// shim (tests/fixtures/auth-shim.sql), then hands back a Pool for the
// PgHarnessProfileRepository to use. This exercises the actual committed
// RLS policies and profile_access_scope() function — nothing about RLS
// behavior is mocked.

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { Client, Pool } from 'pg';

export const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgresql://postgres:test_local_only_pw@127.0.0.1:5432/postgres';
const DEFAULT_TEST_DB_NAME = 'recipebook_api_test';

export const MIGRATIONS_DIR = path.resolve(__dirname, '../../../supabase/migrations');
const SHIM_FILE = path.resolve(__dirname, '../fixtures/auth-shim.sql');
const SHIM_AFTER_MIGRATION = '20260825120900_audit_event.sql';
// Applied before the first migration: a hosted Supabase project's default
// privileges (auto-grants to anon/authenticated/service_role), so privilege
// drift shows up locally, not first on a live project.
const SUPABASE_DEFAULT_PRIVILEGES_FILE = path.resolve(__dirname, '../fixtures/supabase-default-privileges.sql');

function testDbUrl(dbName: string): string {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  return url.toString();
}

/**
 * Each integration test FILE must pass its own distinct `dbName` (e.g. the
 * file's own name). Vitest runs test files in parallel by default, and this
 * function drops-then-creates a database by name — two files racing on the
 * same name corrupts both (a `create database` colliding with a concurrent
 * `drop`/`create`, or one file's rebuild wiping data another file is mid-
 * test on). Defaults to the original fixed name so any pre-existing
 * single-file caller (Layer 4A's profiles.api.test.ts) needs no change.
 */
/** Supabase's API roles. They are cluster-wide, unlike the per-file test
 * databases, so they are created here once under a lock. */
export const SUPABASE_API_ROLES: ReadonlyArray<{ name: string; options: string }> = [
  { name: 'anon', options: 'nologin noinherit' },
  { name: 'authenticated', options: 'nologin noinherit' },
  { name: 'service_role', options: 'nologin noinherit bypassrls' },
];

// Arbitrary constant key for the cluster-role advisory lock. The lock is taken
// in the admin ("postgres") database, which every test file shares.
const ROLE_LOCK_KEY = 4_812_004;

/**
 * Creates any missing role, safely when many test files start at once.
 * The fixtures' own "if not exists … create role" is check-then-create: on a
 * fresh cluster (CI) two parallel files could both see the role missing and
 * one failed with a duplicate pg_authid key (DEFECT_REGISTER D-008). Creating
 * the roles here first, serialized by an advisory lock, closes that race.
 */
export async function ensureClusterRoles(admin: Client, roles: ReadonlyArray<{ name: string; options: string }> = SUPABASE_API_ROLES): Promise<void> {
  await admin.query('select pg_advisory_lock($1)', [ROLE_LOCK_KEY]);
  try {
    for (const role of roles) {
      if (!/^[a-z_][a-z0-9_]*$/.test(role.name)) throw new Error(`bad role name ${role.name}`);
      const { rowCount } = await admin.query('select 1 from pg_roles where rolname = $1', [role.name]);
      if (!rowCount) await admin.query(`create role ${role.name} ${role.options}`);
    }
  } finally {
    await admin.query('select pg_advisory_unlock($1)', [ROLE_LOCK_KEY]);
  }
}

export async function rebuildTestDatabase(dbName: string = DEFAULT_TEST_DB_NAME, options: { stopBeforeMigration?: string } = {}): Promise<Pool> {
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  try {
    await ensureClusterRoles(admin);
    await admin.query(`drop database if exists ${dbName}`);
    await admin.query(`create database ${dbName}`);
  } finally {
    await admin.end();
  }

  const client = new Client({ connectionString: testDbUrl(dbName) });
  await client.connect();
  try {
    // stopBeforeMigration (fixture-only): build a database as it stood BEFORE
    // a given migration, e.g. to hold legacy rows a later invariant forbids.
    const files = (await readdir(MIGRATIONS_DIR))
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .filter((f) => !options.stopBeforeMigration || f < options.stopBeforeMigration);
    await client.query(await readFile(SUPABASE_DEFAULT_PRIVILEGES_FILE, 'utf8'));
    for (const file of files) {
      const sql = await readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
      await client.query(sql);
      if (file === SHIM_AFTER_MIGRATION) {
        await client.query(await readFile(SHIM_FILE, 'utf8'));
      }
    }
  } finally {
    await client.end();
  }

  return new Pool({ connectionString: testDbUrl(dbName) });
}
