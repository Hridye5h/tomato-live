import type { FastifyInstance, FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import { errors as joseErrors, jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import { AppError } from './errors.js';
import type { RateLimiter } from './rate-limit.js';

export const roleSchema = z.enum(['customer', 'restaurant', 'rider', 'admin']);
export type Role = z.infer<typeof roleSchema>;

export interface AuthUser {
  id: string;
  role: Role;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser | null;
  }
}

const ISSUER = 'tomato-live';
const claimsSchema = z.object({ sub: z.uuid(), role: roleSchema });

export class Tokens {
  private readonly key: Uint8Array;

  constructor(secret: string) {
    this.key = new TextEncoder().encode(secret);
  }

  sign(user: AuthUser): Promise<string> {
    return new SignJWT({ role: user.role })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(user.id)
      .setIssuer(ISSUER)
      .setIssuedAt()
      .setExpirationTime('24h')
      .sign(this.key);
  }

  async verify(token: string): Promise<AuthUser> {
    try {
      // The algorithm is fixed here. Trusting the token's own header would allow unsigned tokens.
      const { payload } = await jwtVerify(token, this.key, { algorithms: ['HS256'], issuer: ISSUER });
      const claims = claimsSchema.parse(payload);
      return { id: claims.sub, role: claims.role };
    } catch (error) {
      if (error instanceof joseErrors.JWTExpired) {
        throw new AppError(401, 'TOKEN_EXPIRED', 'Token has expired, log in again');
      }
      throw new AppError(401, 'INVALID_TOKEN', 'Token is not valid');
    }
  }
}

export type RequireRole = (...roles: Role[]) => onRequestAsyncHookHandler;

/** Returns a hook factory: `onRequest: requireRole('rider')`. It runs before the body is even parsed, and applies the caller's rate limit. */
export function createRequireRole(app: FastifyInstance, tokens: Tokens, limiter: RateLimiter): RequireRole {
  app.decorateRequest('user', null);
  return (...roles) =>
    async (request, reply) => {
      const [scheme, token] = (request.headers.authorization ?? '').split(' ');
      if (scheme?.toLowerCase() !== 'bearer' || !token) {
        throw new AppError(401, 'UNAUTHENTICATED', 'Send an Authorization: Bearer <token> header');
      }
      const user = await tokens.verify(token);
      // By account, not by token or IP: a new login does not reset it, and riders sharing an address do not share a limit.
      await limiter.enforce(request.method === 'POST' ? 'write' : 'read', user.id, reply);
      if (!roles.includes(user.role)) {
        throw new AppError(403, 'FORBIDDEN', `Only ${roles.join(' or ')} can do this`);
      }
      request.user = user;
    };
}

/** The caller, on a route protected by requireRole. */
export function currentUser(request: FastifyRequest): AuthUser {
  if (!request.user) throw new Error('currentUser() was used on a route without requireRole()');
  return request.user;
}

/** For routes like /riders/:id, where a rider's id is also their user id. */
export function assertSelf(request: FastifyRequest, id: string): void {
  if (currentUser(request).id !== id) throw new AppError(403, 'FORBIDDEN', 'You can only do this for yourself');
}
