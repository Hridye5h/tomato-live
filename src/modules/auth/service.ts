import type pg from 'pg';
import { isUniqueViolation, withTransaction } from '../../db/pool.js';
import type { AuthUser, Role } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';
import { hashPassword, verifyPassword } from '../../shared/password.js';
import type { LoginInput, RegisterInput } from './schemas.js';

// Checked when the email is unknown, so both kinds of failed login take the same time.
const unknownUserHash = hashPassword('no such user');

export async function registerUser(pool: pg.Pool, input: RegisterInput): Promise<AuthUser> {
  const passwordHash = await hashPassword(input.password);
  try {
    return await withTransaction(pool, async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        'INSERT INTO users (role, name, email, password_hash) VALUES ($1, $2, $3, $4) RETURNING id',
        [input.role, input.name, input.email, passwordHash],
      );
      const id = rows[0]!.id;
      if (input.role === 'restaurant') {
        await tx.query('INSERT INTO restaurants (id, lat, lng, prep_minutes) VALUES ($1, $2, $3, $4)', [
          id,
          input.lat,
          input.lng,
          input.prep_minutes,
        ]);
      } else if (input.role === 'rider') {
        await tx.query('INSERT INTO riders (id, capacity) VALUES ($1, $2)', [id, input.capacity]);
      }
      return { id, role: input.role };
    });
  } catch (error) {
    // Relying on the constraint, not a prior SELECT, stays correct when two requests race.
    if (isUniqueViolation(error, 'users_email_key')) {
      throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
    }
    throw error;
  }
}

export async function login(pool: pg.Pool, { email, password }: LoginInput): Promise<AuthUser> {
  const { rows } = await pool.query<{ id: string; role: Role; password_hash: string | null }>(
    'SELECT id, role, password_hash FROM users WHERE email = $1',
    [email],
  );
  const user = rows[0];
  const matches = await verifyPassword(password, user?.password_hash ?? (await unknownUserHash));
  if (!user?.password_hash || !matches) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is wrong');
  }
  return { id: user.id, role: user.role };
}
