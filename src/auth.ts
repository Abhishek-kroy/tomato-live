// JWT auth with a role claim: customer | restaurant | rider | admin.
import jwt from 'jsonwebtoken';
import type { FastifyRequest } from 'fastify';
import { config } from './config.js';
import { AppError, forbidden } from './errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export type Actor = { id: string; role: Role };

declare module 'fastify' {
  interface FastifyRequest {
    actor?: Actor;
  }
}

export function signToken(actor: Actor): string {
  return jwt.sign({ role: actor.role }, config.JWT_SECRET, {
    subject: actor.id,
    expiresIn: config.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'],
  });
}

function readActor(req: FastifyRequest): Actor {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) throw new AppError(401, 'UNAUTHORIZED', 'Missing bearer token');
  try {
    const payload = jwt.verify(header.slice(7), config.JWT_SECRET) as jwt.JwtPayload;
    return { id: String(payload.sub), role: payload.role as Role };
  } catch {
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired token');
  }
}

/** onRequest hook (runs before body validation): requires a valid token whose role is one of `roles`. */
export function requireRole(...roles: Role[]) {
  return async (req: FastifyRequest) => {
    const actor = readActor(req);
    if (!roles.includes(actor.role)) throw forbidden(`Requires role: ${roles.join(' or ')}`);
    req.actor = actor;
  };
}

/** Riders may only act on their own :id. Admins may act on any. */
export function assertSelf(actor: Actor, id: string) {
  if (actor.role !== 'admin' && actor.id !== id) throw forbidden('You can only act on your own account');
}
