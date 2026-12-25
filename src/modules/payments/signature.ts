import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../../shared/errors.js';

const TOLERANCE_SECONDS = 5 * 60;
const HEADER = /^t=(\d{1,12}),\s*v1=([0-9a-f]{64})$/i;

const hmac = (secret: string, timestamp: string, rawBody: Buffer) =>
  createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();

export function signPayload(secret: string, rawBody: Buffer, nowMs = Date.now()): string {
  const timestamp = String(Math.floor(nowMs / 1000));
  return `t=${timestamp},v1=${hmac(secret, timestamp, rawBody).toString('hex')}`;
}

/**
 * Throws unless the header proves the sender knows the secret and signed these exact bytes recently.
 * The timestamp is part of what is signed, so an old request cannot be given a new time.
 */
export function verifySignature(header: string | undefined, rawBody: Buffer, secret: string, nowMs = Date.now()): void {
  const [, timestamp, signature] = HEADER.exec(header ?? '') ?? [];
  if (!timestamp || !signature) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'X-Signature must look like t=<unix seconds>,v1=<hex signature>');
  }
  // Constant-time comparison: a normal one would leak how many leading bytes were right.
  if (!timingSafeEqual(hmac(secret, timestamp, rawBody), Buffer.from(signature, 'hex'))) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Signature does not match');
  }
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) {
    throw new AppError(401, 'SIGNATURE_EXPIRED', 'Signature timestamp is too far from the current time');
  }
}
