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

/** The token from "Authorization: Bearer <token>". The scheme name is case-insensitive (RFC 9110 §11.1). */
function bearerToken(header: string | undefined): string | null {
  const m = header?.match(/^bearer +(\S+)\s*$/i);
  return m ? m[1] : null;
}

function readActor(req: FastifyRequest): Actor {
  const token = bearerToken(req.headers.authorization);
  if (!token) throw new AppError(401, 'UNAUTHORIZED', 'Missing bearer token');
  try {
    const payload = jwt.verify(token, config.JWT_SECRET) as jwt.JwtPayload;
    return { id: String(payload.sub), role: payload.role as Role };
  } catch {
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired token');
  }
}

/**
 * Rate-limit key, per OWASP API4:2023 ("per client/user") and the @fastify/rate-limit docs (user id, else IP).
 * Only a token that verifies counts as a user, so a junk Authorization header can't open a fresh bucket.
 * Without one, the key is request.ip (we don't trust forwarded IP headers: neither Render nor Cloudflare
 * documents that a client-sent value is replaced).
 */
export function rateLimitKey(req: FastifyRequest): string {
  const token = bearerToken(req.headers.authorization);
  if (token) {
    try {
      return `user:${(jwt.verify(token, config.JWT_SECRET) as jwt.JwtPayload).sub}`;
    } catch {
      // not a valid token: fall through to the IP
    }
  }
  return `ip:${req.ip}`;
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
