// The dispatch queue (BullMQ on Redis). Two producers:
//   - the outbox relay adds a "match" job when an order becomes READY (react within milliseconds)
//   - a job scheduler adds a "tick" job every DISPATCH_TICK_MS (expires offers, retries unmatched orders)
// One worker with concurrency 1 runs them, so matching runs serially, never inside an HTTP request.
import { Queue, Worker } from 'bullmq';
import { config } from '../config.js';
import { createRedis } from '../redis.js';
import { runDispatchTick } from './matcher.js';
import { moduleLogger } from '../logger.js';

const log = moduleLogger('dispatch');

export const DISPATCH_QUEUE = 'dispatch';

let queue: Queue | undefined;
export function dispatchQueue(): Queue {
  queue ??= new Queue(DISPATCH_QUEUE, { connection: createRedis() });
  return queue;
}

export async function startDispatchWorker(): Promise<() => Promise<void>> {
  const q = dispatchQueue();
  await q.upsertJobScheduler('dispatch-tick', { every: config.DISPATCH_TICK_MS }, { name: 'tick', opts: { removeOnComplete: true, removeOnFail: 100 } });

  const worker = new Worker(
    DISPATCH_QUEUE,
    async (job) => {
      const started = Date.now();
      const result = await runDispatchTick();
      const data = { job: job.name, ...result, ms: Date.now() - started };
      // Ticks run every second; log at info only when something happened, so idle ticks don't flood the log.
      if (result.offered || result.expired || result.released || result.autoCancelled) log.info(data, 'dispatch tick');
      else if (result.pending) log.debug(data, 'dispatch tick: orders waiting, no rider offered');
      return result;
    },
    { connection: createRedis(), concurrency: 1 },
  );
  worker.on('failed', (job, err) => log.error({ job: job?.name, err: err.message }, 'dispatch job failed'));
  worker.on('error', (err) => log.error({ err: err.message }, 'dispatch worker error'));
  log.info({ every_ms: config.DISPATCH_TICK_MS }, 'dispatch worker started');

  return async () => {
    await worker.close();
    await q.close();
  };
}
