// One Redis subscriber connection per process, shared by every SSE client.
// Channels are subscribed when the first client for an order connects and dropped when the last leaves.
import { createRedis } from '../redis.js';
import { orderChannel } from './publish.js';
import { moduleLogger } from '../logger.js';

const log = moduleLogger('tracking');

type Listener = (message: string) => void;

const listeners = new Map<string, Set<Listener>>();
let subscriber: ReturnType<typeof createRedis> | undefined;

function sub() {
  if (!subscriber) {
    subscriber = createRedis();
    subscriber.on('message', (channel: string, message: string) => {
      listeners.get(channel)?.forEach((fn) => fn(message));
    });
  }
  return subscriber;
}

export async function listen(orderId: string, fn: Listener): Promise<() => Promise<void>> {
  const channel = orderChannel(orderId);
  let set = listeners.get(channel);
  if (!set) {
    set = new Set();
    listeners.set(channel, set);
    await sub().subscribe(channel);
    log.debug({ channel, channels: listeners.size }, 'subscribed to order channel');
  }
  set.add(fn);
  return async () => {
    set!.delete(fn);
    if (set!.size === 0) {
      listeners.delete(channel);
      await sub().unsubscribe(channel);
      log.debug({ channel, channels: listeners.size }, 'unsubscribed from order channel');
    }
  };
}
