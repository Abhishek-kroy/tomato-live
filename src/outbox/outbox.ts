// Transactional outbox: callers write an event in the SAME transaction as their state change.
// The relay (relay.ts) later publishes it to the queue, so a crash can never lose the hand-off.
import type pg from 'pg';

export type OutboxTopic = 'order.ready' | 'order.released';

export async function addToOutbox(client: pg.PoolClient, topic: OutboxTopic, payload: Record<string, unknown>) {
  await client.query('INSERT INTO outbox (topic, payload) VALUES ($1, $2)', [topic, payload]);
}
