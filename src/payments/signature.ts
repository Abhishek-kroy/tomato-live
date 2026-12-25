// Stripe-style webhook signatures: X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
import { createHmac, timingSafeEqual } from 'node:crypto';

export type SignatureCheck = { ok: true } | { ok: false; reason: 'MALFORMED' | 'BAD_SIGNATURE' | 'STALE_TIMESTAMP' };

export function sign(secret: string, timestamp: number, rawBody: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

export function verifySignature(
  header: string | undefined,
  rawBody: string,
  secret: string,
  toleranceSec: number,
  nowSec = Math.floor(Date.now() / 1000),
): SignatureCheck {
  if (!header) return { ok: false, reason: 'MALFORMED' };
  const parts = Object.fromEntries(header.split(',').map((p) => p.trim().split('=') as [string, string]));
  const t = Number(parts.t);
  const v1 = parts.v1;
  if (!Number.isInteger(t) || !v1 || !/^[0-9a-f]+$/i.test(v1)) return { ok: false, reason: 'MALFORMED' };

  const expected = Buffer.from(sign(secret, t, rawBody), 'hex');
  const given = Buffer.from(v1, 'hex');
  // Constant-time compare so the check doesn't leak how many bytes matched.
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'BAD_SIGNATURE' };

  // The timestamp is inside the signed payload, so an old captured request can't be re-dated: replay blocked.
  if (Math.abs(nowSec - t) > toleranceSec) return { ok: false, reason: 'STALE_TIMESTAMP' };
  return { ok: true };
}
