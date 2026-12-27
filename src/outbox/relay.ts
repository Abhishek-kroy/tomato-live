// Polling publisher for the transactional outbox: reads unsent rows, puts them on the queue, marks them sent.
// FOR UPDATE SKIP LOCKED lets several instances relay in parallel without sending a row twice at once.
// Delivery is at-least-once; the matcher is idempotent (it re-reads orders from Postgres every run).
import { config } from '../config.js';
import { withTx } from '../db/pool.js';
import { dispatchQueue } from '../dispatch/queue.js';
import { moduleLogger } from '../logger.js';

const log = moduleLogger('outbox');

export async function relayOnce(): Promise<number> {
  return withTx(async (c) => {
    const rows = await c.query<{ id: string; topic: string; payload: Record<string, unknown> }>(
      `SELECT id, topic, payload FROM outbox WHERE sent_at IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [config.OUTBOX_BATCH_SIZE],
    );
    if (!rows.rowCount) return 0;
    const q = dispatchQueue();
    for (const row of rows.rows) {
      // Every match job runs a full tick that re-reads all dispatchable orders, so many READY changes need only one.
      // BullMQ deduplication with keepLastIfActive keeps at most one running and one waiting match job.
      await q.add('match', { topic: row.topic, ...row.payload }, { removeOnComplete: true, removeOnFail: 100, deduplication: { id: 'match', keepLastIfActive: true } });
    }
    await c.query('UPDATE outbox SET sent_at = now() WHERE id = ANY($1)', [rows.rows.map((r) => r.id)]);
    log.debug({ count: rows.rowCount, topics: [...new Set(rows.rows.map((r) => r.topic))] }, 'outbox rows relayed to dispatch queue');
    return rows.rowCount;
  });
}

export function startOutboxRelay(): () => Promise<void> {
  let running = true;
  const loop = async () => {
    while (running) {
      try {
        const sent = await relayOnce();
        if (sent === 0) await new Promise((r) => setTimeout(r, config.OUTBOX_POLL_MS));
      } catch (err) {
        log.error({ err: (err as Error).message }, 'outbox relay error');
        await new Promise((r) => setTimeout(r, config.OUTBOX_POLL_MS));
      }
    }
  };
  const done = loop();
  return async () => {
    running = false;
    await done;
  };
}
