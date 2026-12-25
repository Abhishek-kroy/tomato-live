// Background modules. Each start function returns a stop function for graceful shutdown.
export async function startWorkers(): Promise<() => Promise<void>> {
  const stops: Array<() => Promise<void>> = [];
  return async () => {
    for (const stop of stops) await stop();
  };
}
