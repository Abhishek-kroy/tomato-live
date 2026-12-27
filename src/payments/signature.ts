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
  // The header may carry several v1 signatures (e.g. during secret rotation). As Stripe's docs say, the request
  // is valid if any v1 matches; entries are not order-dependent, and other schemes are ignored.
  const pairs = header.split(',').map((p) => p.trim().split('='));
  // t must be plain digits: "1800000000.0" parses as the same number but is not the text that was signed.
  const tText = pairs.find(([k]) => k === 't')?.[1] ?? '';
  const t = /^\d+$/.test(tText) ? Number(tText) : NaN;
  const v1s = pairs.filter(([k, v]) => k === 'v1' && v && /^[0-9a-f]+$/i.test(v)).map(([, v]) => v);
  if (!Number.isInteger(t) || !v1s.length) return { ok: false, reason: 'MALFORMED' };

  const expected = Buffer.from(sign(secret, t, rawBody), 'hex');
  // Constant-time compare so the check doesn't leak how many bytes matched.
  const matches = v1s.some((v1) => {
    const given = Buffer.from(v1, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!matches) return { ok: false, reason: 'BAD_SIGNATURE' };

  // The timestamp is inside the signed payload, so an old captured request can't be re-dated: replay blocked.
  if (Math.abs(nowSec - t) > toleranceSec) return { ok: false, reason: 'STALE_TIMESTAMP' };
  return { ok: true };
}
