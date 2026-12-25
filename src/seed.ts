import type pg from 'pg';
import { withTransaction } from './db/pool.js';
import { hashPassword } from './shared/password.js';

/** Public test logins, listed in the README because the contest asks for them. Never use these for real data. */
export const TEST_PASSWORD = 'tomato-demo-2026';
export const TEST_LOGINS = [
  { role: 'customer', email: 'customer@tomato.test', name: 'Test Customer' },
  { role: 'restaurant', email: 'restaurant@tomato.test', name: 'Test Restaurant' },
  { role: 'rider', email: 'rider@tomato.test', name: 'Test Rider' },
  { role: 'admin', email: 'admin@tomato.test', name: 'Test Admin' },
] as const;

/** Safe to run on every deploy: existing accounts are left as they are. */
export async function seedTestLogins(pool: pg.Pool): Promise<void> {
  const passwordHash = await hashPassword(TEST_PASSWORD);
  await withTransaction(pool, async (tx) => {
    for (const { role, email, name } of TEST_LOGINS) {
      await tx.query(
        'INSERT INTO users (role, name, email, password_hash) VALUES ($1, $2, $3, $4) ON CONFLICT (email) DO NOTHING',
        [role, name, email, passwordHash],
      );
    }
    await tx.query(
      `INSERT INTO restaurants (id, lat, lng) SELECT id, 12.9716, 77.5946 FROM users WHERE email = 'restaurant@tomato.test'
       ON CONFLICT DO NOTHING`,
    );
    await tx.query("INSERT INTO riders (id) SELECT id FROM users WHERE email = 'rider@tomato.test' ON CONFLICT DO NOTHING");
  });
}
