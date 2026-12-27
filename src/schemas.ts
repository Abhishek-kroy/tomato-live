// The one input policy. Every route builds its request schema from these, so a bad value is rejected
// the same way everywhere (400 VALIDATION_ERROR) and never reaches Postgres or Redis.
import { z } from 'zod/v4';
import { GEO_MAX_LAT } from './geo.js';

export const idParam = z.object({ id: z.uuid() });

// Postgres text cannot hold NUL, and a lone UTF-16 surrogate is not valid UTF-8. Other C0 control
// characters (and DEL) have no place in a name or an id. Multiline text (a question, a cancel reason)
// may still contain tab and newline.
const VISIBLE = /[^\s\u200b-\u200d\u2060\ufeff]/;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
// Also bidi controls (U+200E/F, U+202A-E, U+2066-9): they can make text display differently from what it is.
const CONTROL = /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const CONTROL_MULTILINE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

/** A trimmed, non-empty string of at most `max` characters with no control characters. */
export const text = (max: number, opts: { multiline?: boolean } = {}) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !(opts.multiline ? CONTROL_MULTILINE : CONTROL).test(s) && !LONE_SURROGATE.test(s), 'Invalid characters')
    // At least one visible character: a name of only zero-width spaces would show as nothing.
    .refine((s) => VISIBLE.test(s), 'Must contain a visible character');

/**
 * A number, also accepted as a numeric string ("12", "1e3") because the brief fixes no body format.
 * Unlike z.coerce.number, an empty string, a boolean, null or an array is rejected (z.coerce turns "" into 0),
 * and so are NaN and Infinity.
 */
const NUMERIC = /^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i;
export const num = () => z.union([z.number(), z.string().regex(NUMERIC, 'must be a number').transform(Number)]).pipe(z.number());

/** A whole number within [min, max] (see `num`). */
export const int = (min: number, max: number) => num().pipe(z.number().int().min(min).max(max));

/** Money in rupees with whole paise only (providers send integer minor units), within [min, max]. */
export const money = (min: number, max: number) =>
  num().pipe(
    z
      .number()
      .min(min)
      .max(max)
      .refine((a) => Number(a.toFixed(2)) === a, 'has more than 2 decimal places'),
  );

// Latitude stops at ±85.05112878 because Redis GEO rejects anything closer to the poles.
export const pointSchema = z.object({
  lat: num().pipe(z.number().min(-GEO_MAX_LAT).max(GEO_MAX_LAT)),
  lng: num().pipe(z.number().min(-180).max(180)),
});
