import { loadConfig } from './config.js';
import { runMigrations } from './db/migrations.js';
import { createPool } from './db/pool.js';
import { seedTestLogins } from './seed.js';

const pool = createPool(loadConfig().DATABASE_URL);
try {
  const applied = await runMigrations(pool);
  console.log(applied.length > 0 ? `Applied: ${applied.join(', ')}` : 'Database is up to date');
  if (process.argv.includes('--seed')) {
    await seedTestLogins(pool);
    console.log('Test logins are ready');
  }
} finally {
  await pool.end();
}
