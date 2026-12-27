// Background modules. Each start function returns a stop function for graceful shutdown.
import { startDispatchWorker } from './dispatch/queue.js';
import { startOutboxRelay } from './outbox/relay.js';
import { startOfflineSweeper } from './locations/store.js';
import { startIdempotencyReaper } from './orders/service.js';

import { moduleLogger } from './logger.js';

const log = moduleLogger('workers');

export async function startWorkers(): Promise<() => Promise<void>> {
  const stops: Array<() => Promise<void>> = [];
  stops.push(startOutboxRelay());
  stops.push(await startDispatchWorker());
  stops.push(startOfflineSweeper());
  stops.push(startIdempotencyReaper());
  log.info('outbox relay, dispatch worker, offline sweeper and idempotency key reaper started');
  return async () => {
    for (const stop of stops) await stop();
  };
}
