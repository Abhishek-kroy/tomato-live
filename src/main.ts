// Entry point. PROCESS_ROLE decides what this process runs:
//   api    -> HTTP API + SSE gateway
//   worker -> outbox relay, dispatch worker, offline sweeper
//   all    -> both (one deployable, as the brief allows)
import { config } from './config.js';
import { migrate } from './db/migrate.js';
import { buildApp } from './app.js';
import { routes } from './routes.js';
import { startWorkers } from './workers.js';
import { moduleLogger } from './logger.js';
import { rebuildRiderOrderSets } from './tracking/fanout.js';

const log = moduleLogger('main');

async function main() {
  const applied = await migrate();
  log.info({ applied }, applied.length ? 'migrations applied' : 'migrations up to date');
  const rebuilt = await rebuildRiderOrderSets();
  log.info({ orders: rebuilt }, 'rider order sets rebuilt from Postgres');
  const stops: Array<() => Promise<void>> = [];

  if (config.PROCESS_ROLE !== 'api') stops.push(await startWorkers());

  if (config.PROCESS_ROLE !== 'worker') {
    const app = await buildApp(routes);
    await app.listen({ port: config.PORT, host: '0.0.0.0' });
    stops.push(() => app.close());
  }
  log.info({
    role: config.PROCESS_ROLE, port: config.PORT, node_env: config.NODE_ENV,
    gemini_model: config.GEMINI_MODEL, gemini_keys: config.GEMINI_API_KEYS.length,
    eval_hooks: config.EVAL_HOOKS_ENABLED, batching: config.BATCHING_ENABLED, tick_ms: config.DISPATCH_TICK_MS,
  }, 'started');

  const shutdown = async (signal: string) => {
    log.info({ signal }, 'shutting down');
    for (const stop of stops.reverse()) await stop();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  log.fatal({ err }, 'startup failed');
  process.exit(1);
});
