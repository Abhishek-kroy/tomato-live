// Rule-based delay classifier for ops and for "why is it late?". Pure function, thresholds from env.
import { config } from '../config.js';
import { haversineKm, type Point } from '../geo.js';
import { travelSec } from '../tracking/eta.js';

export const DELAY_REASONS = ['ON_TIME', 'PAYMENT_PENDING', 'RESTAURANT_SLOW', 'NO_RIDER_AVAILABLE', 'RIDER_FAR', 'IN_TRANSIT_SLOW'] as const;
export type DelayReason = (typeof DELAY_REASONS)[number];

export type DelayInput = {
  status: string;
  paid: boolean;
  rider_id: string | null;
  created_at: Date;
  accepted_at: Date | null;
  ready_at: Date | null;
  picked_up_at: Date | null;
  prep_time_sec: number;
  pickup: Point;
  dropoff: Point;
  riderAt: Point | null;
};

export type Delay = { reason: DelayReason; waiting_sec: number; explanation: string };

export function classifyDelay(o: DelayInput, now = Date.now()): Delay {
  const since = (d: Date | null) => (d ? Math.round((now - d.getTime()) / 1000) : 0);

  if (o.status === 'DELIVERED' || o.status === 'CANCELLED') {
    return { reason: 'ON_TIME', waiting_sec: 0, explanation: `The order is ${o.status.toLowerCase()}.` };
  }
  if (o.status === 'PLACED' && !o.paid && since(o.created_at) > config.DELAY_PAYMENT_PENDING_SEC) {
    return { reason: 'PAYMENT_PENDING', waiting_sec: since(o.created_at), explanation: 'Payment has not been confirmed yet, so the restaurant cannot accept the order.' };
  }
  if (o.status === 'PLACED' && o.paid && since(o.created_at) > config.DELAY_RESTAURANT_SLOW_SEC) {
    return { reason: 'RESTAURANT_SLOW', waiting_sec: since(o.created_at), explanation: 'The restaurant has not accepted the order yet.' };
  }
  if (o.status === 'ACCEPTED' && since(o.accepted_at) > Math.max(o.prep_time_sec, config.DELAY_RESTAURANT_SLOW_SEC)) {
    return { reason: 'RESTAURANT_SLOW', waiting_sec: since(o.accepted_at), explanation: 'The restaurant is taking longer than usual to prepare the food.' };
  }
  if (o.status === 'READY' && !o.rider_id && since(o.ready_at) > config.DELAY_NO_RIDER_SEC) {
    return { reason: 'NO_RIDER_AVAILABLE', waiting_sec: since(o.ready_at), explanation: 'The food is ready but no rider has accepted it yet.' };
  }
  if (o.status === 'READY' && o.rider_id && o.riderAt && haversineKm(o.riderAt, o.pickup) > config.DELAY_RIDER_FAR_KM) {
    return { reason: 'RIDER_FAR', waiting_sec: since(o.ready_at), explanation: 'The assigned rider is still far from the restaurant.' };
  }
  if (o.status === 'PICKED_UP' && since(o.picked_up_at) > travelSec(o.pickup, o.dropoff) * config.DELAY_IN_TRANSIT_SLOW_FACTOR) {
    return { reason: 'IN_TRANSIT_SLOW', waiting_sec: since(o.picked_up_at), explanation: 'The rider is taking longer than expected on the way to you (likely traffic).' };
  }
  return { reason: 'ON_TIME', waiting_sec: 0, explanation: 'The order is on track.' };
}
