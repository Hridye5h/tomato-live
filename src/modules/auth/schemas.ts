import { z } from 'zod';
import { roleSchema } from '../../shared/auth.js';
import { latSchema, lngSchema } from '../../shared/geo.js';

const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
const account = {
  name: z.string().trim().min(1).max(100),
  email,
  password: z.string().min(8).max(128),
};

/** There is no admin option: admins are only ever seeded. */
export const registerSchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('customer'), ...account }),
  z.object({
    role: z.literal('restaurant'),
    ...account,
    lat: latSchema,
    lng: lngSchema,
    prep_minutes: z.number().int().min(1).max(180).default(15),
  }),
  z.object({ role: z.literal('rider'), ...account, capacity: z.number().int().min(1).max(10).default(2) }),
]);
export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z.object({ email, password: z.string().min(1).max(128) });
export type LoginInput = z.infer<typeof loginSchema>;

export const sessionSchema = z.object({ id: z.uuid(), role: roleSchema, token: z.string() });
