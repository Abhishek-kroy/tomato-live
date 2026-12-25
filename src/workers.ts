// Background modules. Each start function returns a stop function for graceful shutdown.
import { startDispatchWorker } from './dispatch/queue.js';
import { startOutboxRelay } from './outbox/relay.js';
import { startOfflineSweeper } from './locations/store.js';

const log = (msg: string, data?: unknown) => {
  if (process.env.LOG_LEVEL !== 'silent') console.log(JSON.stringify({ msg, ...((data as object) ?? {}), time: new Date().toISOString() }));
};

export async function startWorkers(): Promise<() => Promise<void>> {
  const stops: Array<() => Promise<void>> = [];
  stops.push(startOutboxRelay(log));
  stops.push(await startDispatchWorker(log));
  stops.push(startOfflineSweeper((ids) => log('riders went offline', { count: ids.length })));
  return async () => {
    for (const stop of stops) await stop();
  };
}
