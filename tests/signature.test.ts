// Webhook signatures: Stripe-style header, valid if any v1 entry matches (order of entries doesn't matter).
import { describe, expect, it } from 'vitest';
import { sign, verifySignature } from '../src/payments/signature.js';

const secret = 'whsec_test';
const body = '{"id":"evt_1"}';
const t = 1_800_000_000;
const good = sign(secret, t, body);
const wrong = '0'.repeat(64);
const check = (header: string) => verifySignature(header, body, secret, 300, t);

describe('verifySignature', () => {
  it('accepts a header with one valid v1', () => {
    expect(check(`t=${t},v1=${good}`)).toEqual({ ok: true });
  });

  it.each([
    [`t=${t},v1=${good},v1=${wrong}`],
    [`t=${t},v1=${wrong},v1=${good}`],
    [`t=${t},v0=${wrong},v1=${good}`],
  ])('accepts %s: any matching v1 is enough, whatever the order', (header) => {
    expect(check(header)).toEqual({ ok: true });
  });

  it('rejects when no v1 matches', () => {
    expect(check(`t=${t},v1=${wrong},v1=${wrong}`)).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
  });

  it.each([[`v1=${good}`], [`t=${t}`], [`t=abc,v1=${good}`], [`t=${t}.0,v1=${good}`], [`t=+${t},v1=${good}`], ['']])('reports %s as malformed', (header) => {
    expect(check(header)).toEqual({ ok: false, reason: 'MALFORMED' });
  });

  it('rejects a valid signature with a stale timestamp', () => {
    expect(verifySignature(`t=${t},v1=${good}`, body, secret, 300, t + 301)).toEqual({ ok: false, reason: 'STALE_TIMESTAMP' });
  });
});
