export interface ShutdownStep {
  name: string;
  run: () => Promise<void> | void;
}

export interface ServiceLifecycle {
  shutdown: (signal: string) => Promise<void>;
  isShuttingDown: () => boolean;
}

/**
 * Coordinates idempotent, ordered graceful shutdown for standalone or combined
 * API + worker processes. Errors in one step are logged and never block later
 * cleanup steps (ensuring database/Redis connections are always closed).
 */
export function createServiceLifecycle(
  steps: ShutdownStep[],
  onLog: (entry: Record<string, unknown>) => void = (entry) =>
    console.log(JSON.stringify(entry)),
): ServiceLifecycle {
  let shuttingDown = false;
  let activeShutdown: Promise<void> | null = null;

  const shutdown = (signal: string): Promise<void> => {
    if (activeShutdown) return activeShutdown;
    shuttingDown = true;

    activeShutdown = (async () => {
      onLog({ level: "info", event: "shutdown_started", signal });
      for (const step of steps) {
        try {
          await step.run();
        } catch (err) {
          onLog({
            level: "error",
            event: "shutdown_step_failed",
            step: step.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      onLog({ level: "info", event: "shutdown_completed", signal });
    })();

    return activeShutdown;
  };

  return {
    shutdown,
    isShuttingDown: () => shuttingDown,
  };
}
