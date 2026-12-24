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

/**
 * Creates a signal handler that triggers `lifecycle.shutdown()` once and arms
 * a bounded timeout fuse (`unref()`'d and cleared on completion) so a hung
 * shutdown step cannot stall past the host's SIGTERM grace period, while normal
 * shutdown completes without force-exiting.
 */
export function createShutdownSignalHandler(options: {
  lifecycle: ServiceLifecycle;
  timeoutMs?: number;
  onTimeout: (signal: string) => void;
  onLog?: (entry: Record<string, unknown>) => void;
}): (signal: string) => void {
  const timeoutMs = options.timeoutMs ?? 8_000;
  const log =
    options.onLog ?? ((entry) => console.error(JSON.stringify(entry)));
  let triggered = false;
  let fuseTimer: ReturnType<typeof setTimeout> | null = null;

  return (signal: string): void => {
    if (triggered) return;
    triggered = true;

    fuseTimer = setTimeout(() => {
      fuseTimer = null;
      log({
        level: "error",
        event: "shutdown_timeout_exceeded",
        signal,
        timeoutMs,
      });
      options.onTimeout(signal);
    }, timeoutMs);
    fuseTimer.unref?.();

    void options.lifecycle.shutdown(signal).finally(() => {
      if (fuseTimer !== null) {
        clearTimeout(fuseTimer);
        fuseTimer = null;
      }
    });
  };
}
