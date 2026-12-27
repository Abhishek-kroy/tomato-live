// Fan-out of live events to SSE subscribers through Redis pub/sub channel order:<id>.
import { redis } from '../redis.js';

export const orderChannel = (orderId: string) => `order:${orderId}`;

export type TrackingEvent =
  | { type: 'status'; status: string; rider_id: string | null; at: string }
  | { type: 'location'; lat: number; lng: number; at: string }
  | { type: 'eta'; eta_seconds: number; eta_at: string; leg: 'to_restaurant' | 'to_customer' | 'waiting' | 'waiting_for_rider' };

export async function publish(orderId: string, event: TrackingEvent): Promise<void> {
  await redis.publish(orderChannel(orderId), JSON.stringify(event));
}
