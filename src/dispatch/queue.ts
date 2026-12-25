// The dispatch queue (BullMQ on Redis). Two producers:
//   - the outbox relay adds a "match" job when an order becomes READY (react within milliseconds)
//   - a job scheduler adds a "tick" job every DISPATCH_TICK_MS (expires offers, retries unmatched orders)
// One worker with concurrency 1 runs them, so matching runs serially, never inside an HTTP request.
import { Queue, Worker } from 'bullmq';
import { config } from '../config.js';
import { createRedis } from '../redis.js';
import { runDispatchTick } from './matcher.js';

export const DISPATCH_QUEUE = 'dispatch';

let queue: Queue | undefined;
export function dispatchQueue(): Queue {
  queue ??= new Queue(DISPATCH_QUEUE, { connection: createRedis() });
  return queue;
}

export async function startDispatchWorker(log: (msg: string, data?: unknown) => void): Promise<() => Promise<void>> {
  const q = dispatchQueue();
  await q.upsertJobScheduler('dispatch-tick', { every: config.DISPATCH_TICK_MS }, { name: 'tick', opts: { removeOnComplete: true, removeOnFail: 100 } });

  const worker = new Worker(
    DISPATCH_QUEUE,
    async () => {
      const result = await runDispatchTick();
      if (result.offered || result.expired) log('dispatch tick', result);
      return result;
    },
    { connection: createRedis(), concurrency: 1 },
  );
  worker.on('failed', (job, err) => log('dispatch job failed', { job: job?.name, err: err.message }));

  return async () => {
    await worker.close();
    await q.close();
  };
}
