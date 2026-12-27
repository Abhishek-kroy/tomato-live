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
  // Cancellation rules. Every status before DELIVERED has a way out, so no order can be stuck:
  //   PLACED    customer, restaurant, admin
  //   ACCEPTED  restaurant, admin (the kitchen has started)
  //   READY     customer and restaurant only while no rider is assigned (guard in service); admin always.
  //             A rider who goes offline is released by the dispatcher, so the order never waits on them.
  //   PICKED_UP admin only: a lost delivery (the rider vanished with the food) is closed by ops.
  { from: 'PLACED', to: 'CANCELLED', roles: ['customer', 'restaurant', 'admin'] },
  { from: 'ACCEPTED', to: 'CANCELLED', roles: ['restaurant', 'admin'] },
  { from: 'READY', to: 'CANCELLED', roles: ['customer', 'restaurant', 'admin'] },
  { from: 'PICKED_UP', to: 'CANCELLED', roles: ['admin'] },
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
