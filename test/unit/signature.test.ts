import { createHmac } from 'node:crypto';
import { expect, test } from 'vitest';
import { signPayload, verifySignature } from '../../src/modules/payments/signature.js';
import { AppError } from '../../src/shared/errors.js';

const secret = 'whsec_for_automated_tests';
const now = 1_798_200_000_000;
const seconds = now / 1000;
const body = Buffer.from('{"id":"evt_1",  "amount":20.30}');

// Built straight from the brief's formula, not with our own signing function.
const byTheBrief = (t: number | string, raw = body, key = secret) =>
  `t=${t},v1=${createHmac('sha256', key).update(`${t}.${raw.toString()}`).digest('hex')}`;

function check(header: string | undefined, raw = body): string {
  try {
    verifySignature(header, raw, secret, now);
    return 'ok';
  } catch (error) {
    return error instanceof AppError ? `${error.statusCode} ${error.code}` : `crash: ${String(error)}`;
  }
}

test('accepts a signature made with the formula in the brief, and so does our mock provider', () => {
  expect(check(byTheBrief(seconds))).toBe('ok');
  expect(signPayload(secret, body, now)).toBe(byTheBrief(seconds));
});

test('allows five minutes of clock difference, and no more', () => {
  expect([-300, 300].map((d) => check(byTheBrief(seconds + d)))).toEqual(['ok', 'ok']);
  expect([-301, 301].map((d) => check(byTheBrief(seconds + d)))).toEqual(['401 SIGNATURE_EXPIRED', '401 SIGNATURE_EXPIRED']);
});

const good = byTheBrief(seconds);
test.each([
  ['missing', undefined],
  ['empty', ''],
  ['no signature', `t=${seconds}`],
  ['too short', good.slice(0, -2)],
  ['not hex', `t=${seconds},v1=${'z'.repeat(64)}`],
  ['made with another secret', byTheBrief(seconds, body, 'wrong')],
  ['old signature with a new time', byTheBrief(seconds - 9999).replace(/t=\d+/, `t=${seconds}`)],
  ['time is not a number', byTheBrief('NaN')],
])('refuses a header that is %s', (_name, header) => {
  expect(check(header)).toBe('401 INVALID_SIGNATURE');
});

test('refuses a changed body, even if only the spacing changed', () => {
  expect(check(good, Buffer.from('{"id":"evt_1",  "amount":99.30}'))).toBe('401 INVALID_SIGNATURE');
  expect(check(good, Buffer.from(JSON.stringify(JSON.parse(body.toString()))))).toBe('401 INVALID_SIGNATURE');
});
