// Small Zod schemas shared by several route modules.
import { z } from 'zod/v4';
import { GEO_MAX_LAT } from './geo.js';

export const idParam = z.object({ id: z.uuid() });

// Latitude stops at ±85.05112878 because Redis GEO rejects anything closer to the poles.
export const pointSchema = z.object({
  lat: z.coerce.number().min(-GEO_MAX_LAT).max(GEO_MAX_LAT),
  lng: z.coerce.number().min(-180).max(180),
});
