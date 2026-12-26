import Fastify from 'fastify';
import type { Redis } from 'ioredis';
import { SignJWT } from 'jose';
import { expect, test } from 'vitest';
import { createRequireRole, currentUser, Tokens } from '../../src/shared/auth.js';
import { registerErrorHandling } from '../../src/shared/errors.js';
import { RateLimiter } from '../../src/shared/rate-limit.js';

const SECRET = 'a-secret-that-is-at-least-32-characters';
const tokens = new Tokens(SECRET);
const noLimits = new RateLimiter({} as Redis, Fastify().log, false);
const rider = { id: '3f0e9f4e-6d0c-4c8b-9a55-0d8a4b8f7f10', role: 'rider' } as const;

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const forge = (claims: Record<string, unknown>, exp: string, secret = SECRET, alg = 'HS256') =>
  new SignJWT(claims).setProtectedHeader({ alg }).setSubject(rider.id).setIssuer('tomato-live').setExpirationTime(exp)
    .sign(new TextEncoder().encode(secret));

function call(authorization?: string) {
  const app = Fastify();
  registerErrorHandling(app);
  const requireRole = createRequireRole(app, tokens, noLimits);
  app.get('/customers-only', { onRequest: requireRole('customer') }, () => 'ok');
  app.get('/riders', { onRequest: requireRole('rider', 'admin') }, (request) => currentUser(request));
  return (url: string) => app.inject({ url, headers: authorization === undefined ? {} : { authorization } });
}
const code = (res: { json: () => { error: { code: string } } }) => res.json().error.code;

test('an allowed role gets in and is identified', async () => {
  const res = await call(`Bearer ${await tokens.sign(rider)}`)('/riders');
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual(rider);
});

test('a rider token is refused on a customer route', async () => {
  const res = await call(`Bearer ${await tokens.sign(rider)}`)('/customers-only');
  expect([res.statusCode, code(res)]).toEqual([403, 'FORBIDDEN']);
});

test.each([undefined, '', 'Bearer', 'Basic abc'])('no usable token (%s) is 401', async (header) => {
  const res = await call(header)('/riders');
  expect([res.statusCode, code(res)]).toEqual([401, 'UNAUTHENTICATED']);
});

test('forged and altered tokens are refused', async () => {
  const good = await tokens.sign(rider);
  const [header, , signature] = good.split('.');
  const claims = { sub: rider.id, role: 'admin', iss: 'tomato-live', exp: 4102444800 };
  const bad = {
    'signed with another secret': await forge({ role: 'admin' }, '1h', 'some-other-secret-at-least-32-characters'),
    'payload swapped': `${header}.${b64(claims)}.${signature}`,
    'unsigned, alg none': `${b64({ alg: 'none' })}.${b64(claims)}.`,
    'another algorithm': await forge({ role: 'admin' }, '1h', SECRET.repeat(2), 'HS512'),
    'unknown role': await forge({ role: 'superuser' }, '1h'),
    garbage: 'not-a-token',
  };
  for (const [name, token] of Object.entries(bad)) {
    const res = await call(`Bearer ${token}`)('/riders');
    expect([name, res.statusCode, code(res)]).toEqual([name, 401, 'INVALID_TOKEN']);
  }
});

test('an expired token says so', async () => {
  const res = await call(`Bearer ${await forge({ role: 'rider' }, '-1s')}`)('/riders');
  expect([res.statusCode, code(res)]).toEqual([401, 'TOKEN_EXPIRED']);
});
