// Entry point. PROCESS_ROLE decides what this process runs:
//   api    -> HTTP API + SSE gateway
//   worker -> outbox relay, dispatch worker, offline sweeper
//   all    -> both (one deployable, as the brief allows)
import { config } from './config.js';
import { migrate } from './db/migrate.js';
import { buildApp } from './app.js';
import { routes } from './routes.js';
import { startWorkers } from './workers.js';

async function main() {
  await migrate();
  const stops: Array<() => Promise<void>> = [];

  if (config.PROCESS_ROLE !== 'api') stops.push(await startWorkers());

  if (config.PROCESS_ROLE !== 'worker') {
    const app = await buildApp(routes);
    await app.listen({ port: config.PORT, host: '0.0.0.0' });
    stops.push(() => app.close());
  }

  const shutdown = async () => {
    for (const stop of stops.reverse()) await stop();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
