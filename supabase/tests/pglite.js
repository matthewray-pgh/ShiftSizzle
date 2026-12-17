// Shared set-up for the database tests: an in-memory Postgres (PGlite) with a
// stand-in for Supabase's `auth` schema, the migrations in order, and a way
// to run a query as a particular signed-in user.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PGlite } from '@electric-sql/pglite';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

// Just enough of Supabase's auth schema and roles for the migrations and
// policies: auth.uid() reads a session setting the tests control.
const AUTH_STUB = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  create schema auth;
  create table auth.users (id uuid primary key default gen_random_uuid(), email text, raw_user_meta_data jsonb default '{}');
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
  create function auth.email() returns text language sql stable security definer as $$ select email from auth.users where id = auth.uid() $$;
  grant usage on schema public, auth to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
`;

export const migrationFiles = () =>
  readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql')).sort();

export const createDatabase = async () => {
  const db = new PGlite();
  await db.exec(AUTH_STUB);
  return db;
};

export const applyMigration = async (db, file) => {
  // PGlite has no pgcrypto; gen_random_uuid() is built into Postgres 13+.
  await db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8').replace(/create extension[^;]*;/gi, ''));
};

export const one = async (db, sql, params) => (await db.query(sql, params)).rows[0];

// Runs `sql` as a signed-in user (or anonymously when `uid` is null) and
// returns `{ ok, rows }` or `{ ok: false, error }`.
export const runAs = async (db, uid, sql, params = []) => {
  await db.exec(uid ? `set role authenticated; set test.uid = '${uid}';` : `set role anon; set test.uid = '';`);

  try {
    return { ok: true, rows: (await db.query(sql, params)).rows };
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    await db.exec(`reset role; set test.uid = '';`);
  }
};
