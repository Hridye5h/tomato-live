import { afterAll, beforeAll, expect, test } from 'vitest';
import { seedTestLogins, TEST_LOGINS, TEST_PASSWORD } from '../../src/seed.js';
import { Tokens } from '../../src/shared/auth.js';
import { testConfig } from '../env.js';
import { startTestApp, type TestApp } from '../harness.js';

interface Session {
  id: string;
  role: string;
  token: string;
}

let t: TestApp;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.close());

const post = (path: string, payload: object) => t.app.inject({ method: 'POST', url: `/api/auth/${path}`, payload });
const errorCode = (res: { json: () => unknown }) => (res.json() as { error: { code: string } }).error.code;
const password = 'correct horse';

test.each([
  ['customer', {}, null],
  ['restaurant', { lat: 12.97, lng: 77.59 }, { table: 'restaurants', row: { lat: 12.97, prep_minutes: 15 } }],
  ['rider', { capacity: 3 }, { table: 'riders', row: { capacity: 3, load: 0 } }],
])('a %s can register, then log in with any letter case', async (role, extra, profile) => {
  const res = await post('register', { role, name: 'Asha', email: `${role}@Example.com`, password, ...extra });
  expect(res.statusCode).toBe(201);
  const session = res.json<Session>();
  expect(await new Tokens(testConfig.JWT_SECRET).verify(session.token)).toEqual({ id: session.id, role });

  const login = await post('login', { email: `${role}@EXAMPLE.com`, password });
  expect(login.statusCode).toBe(200);
  expect(login.json<Session>()).toMatchObject({ id: session.id, role });

  if (profile) {
    const { rows } = await t.pool.query(`SELECT * FROM ${profile.table} WHERE id = $1`, [session.id]);
    expect(rows[0]).toMatchObject(profile.row);
  }
});

test('passwords are never stored as text', async () => {
  const { rows } = await t.pool.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE password_hash IS NOT NULL');
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) expect(row.password_hash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{64}$/);
});

test.each([
  ['admin role', { role: 'admin' }],
  ['short password', { password: 'short' }],
  ['bad email', { email: 'nope' }],
  ['blank name', { name: '  ' }],
  ['restaurant without a location', { role: 'restaurant' }],
  ['impossible latitude', { role: 'restaurant', lat: 91, lng: 0 }],
])('registration is refused: %s', async (_name, change) => {
  const res = await post('register', { role: 'customer', name: 'A', email: 'refused@example.com', password, ...change });
  expect([res.statusCode, errorCode(res)]).toEqual([400, 'VALIDATION_ERROR']);
});

test('the same email registered 10 times at once creates one account', async () => {
  const body = { role: 'rider', name: 'A', email: 'race@example.com', password };
  const results = await Promise.all(Array.from({ length: 10 }, () => post('register', body)));
  expect(results.filter((r) => r.statusCode === 201)).toHaveLength(1);
  const refused = results.filter((r) => r.statusCode !== 201);
  expect(new Set(refused.map((r) => `${r.statusCode} ${errorCode(r)}`))).toEqual(new Set(['409 EMAIL_TAKEN']));
  // Refused attempts must leave no half-created rider behind.
  const { rows } = await t.pool.query(
    "SELECT 1 FROM users u JOIN riders r USING (id) WHERE u.email = 'race@example.com'",
  );
  expect(rows).toHaveLength(1);
});

test('a wrong password and an unknown email look the same', async () => {
  const wrong = await post('login', { email: 'customer@example.com', password: 'wrong password' });
  const unknown = await post('login', { email: 'nobody@example.com', password });
  for (const res of [wrong, unknown]) expect([res.statusCode, errorCode(res)]).toEqual([401, 'INVALID_CREDENTIALS']);
});

test('test logins work for every role, and seeding twice is harmless', async () => {
  await seedTestLogins(t.pool);
  await seedTestLogins(t.pool);
  for (const { role, email } of TEST_LOGINS) {
    const res = await post('login', { email, password: TEST_PASSWORD });
    expect([role, res.statusCode, res.json<Session>().role]).toEqual([role, 200, role]);
  }
});
