import Fastify from 'fastify';
import { validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { AppError, errorSchema, registerErrorHandling } from '../../src/shared/errors.js';

function build() {
  const app = Fastify().withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  registerErrorHandling(app);
  app.post('/echo', { schema: { body: z.object({ n: z.number() }) } }, (req) => req.body);
  app.get('/conflict', () => {
    throw new AppError(409, 'ILLEGAL_TRANSITION', 'Not allowed', { from: 'PLACED' });
  });
  app.get('/crash', () => {
    throw new Error('password=hunter2');
  });
  return app;
}

const json = { 'content-type': 'application/json' };

test.each([
  ['invalid body', { method: 'POST', url: '/echo', payload: { n: 'x' } }, 400, 'VALIDATION_ERROR'],
  ['malformed JSON', { method: 'POST', url: '/echo', headers: json, payload: '{' }, 400, 'BAD_REQUEST'],
  ['unsupported type', { method: 'POST', url: '/echo', headers: { 'content-type': 'text/csv' }, payload: 'a' }, 415, 'UNSUPPORTED_MEDIA_TYPE'],
  ['unknown route', { method: 'GET', url: '/nope' }, 404, 'NOT_FOUND'],
  ['expected failure', { method: 'GET', url: '/conflict' }, 409, 'ILLEGAL_TRANSITION'],
  ['unexpected failure', { method: 'GET', url: '/crash' }, 500, 'INTERNAL_ERROR'],
] as const)('%s uses the shared error shape', async (_name, request, status, code) => {
  const res = await build().inject(request);
  expect(res.statusCode).toBe(status);
  expect(errorSchema.parse(res.json()).error.code).toBe(code);
});

test('details of an unexpected failure are not shown to the caller', async () => {
  const res = await build().inject('/crash');
  expect(res.body).not.toContain('hunter2');
});
