// The only legal order transitions, with who may make each one.
// Every status change in the codebase goes through `findTransition`.
import type { Role } from '../auth.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];

export type Transition = {
  from: Status;
  to: Status;
  roles: Role[];
};

export const TRANSITIONS: Transition[] = [
  { from: 'PLACED', to: 'ACCEPTED', roles: ['restaurant', 'admin'] }, // only after payment (guard in service)
  { from: 'ACCEPTED', to: 'READY', roles: ['restaurant', 'admin'] }, // triggers dispatch via the outbox
  { from: 'READY', to: 'PICKED_UP', roles: ['rider', 'admin'] }, // only the assigned rider
  { from: 'PICKED_UP', to: 'DELIVERED', roles: ['rider', 'admin'] },
  // Cancellation rules: the customer can cancel until the restaurant accepts;
  // the restaurant until the food is ready; ops (admin) until pickup. Nobody after pickup.
  { from: 'PLACED', to: 'CANCELLED', roles: ['customer', 'restaurant', 'admin'] },
  { from: 'ACCEPTED', to: 'CANCELLED', roles: ['restaurant', 'admin'] },
  { from: 'READY', to: 'CANCELLED', roles: ['admin'] },
];

export function findTransition(from: Status, to: Status): Transition | undefined {
  return TRANSITIONS.find((t) => t.from === from && t.to === to);
}

/** Timestamp column set when an order enters each status. */
export const STATUS_TIMESTAMP: Record<Status, string> = {
  PLACED: 'created_at',
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
};
