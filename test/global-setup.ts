import pg from 'pg';
import { runMigrations } from '../src/db/migrations.js';
import { createPool } from '../src/db/pool.js';
import { testConfig } from './env.js';

/** Recreates the test database, so every run also proves the migrations work from empty. */
export default async function setup(): Promise<void> {
  const url = new URL(testConfig.DATABASE_URL);
  const name = url.pathname.slice(1);
  if (!/^\w+_test$/.test(name)) throw new Error(`Refusing to recreate "${name}": test databases must end in _test`);

  url.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }

  const pool = createPool(testConfig.DATABASE_URL);
  try {
    await runMigrations(pool);
  } finally {
    await pool.end();
  }
}
