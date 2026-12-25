// Small Zod schemas shared by several route modules.
import { z } from 'zod/v4';

export const idParam = z.object({ id: z.uuid() });

export const pointSchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
});
