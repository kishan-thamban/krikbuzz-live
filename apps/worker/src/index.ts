import { loadWorkerEnv } from "./env.js";
import { startWorkerRuntime } from "./runtime.js";

function main(): void {
  const env = loadWorkerEnv();
  const runtime = startWorkerRuntime({ env });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Worker received ${signal}, shutting down...`);
    await runtime.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

main();
