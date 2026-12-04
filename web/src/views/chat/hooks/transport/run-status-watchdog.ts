import type { RunEventHandlerOptions } from "./runEventHandlers.ts";

const RUN_STATUS_WATCHDOG_INTERVAL_MS = 8_000;

export function createRunStatusWatchdog(
  currentRunId: { readonly current: string | null },
  verifyRunStatus: RunEventHandlerOptions["processor"]["verifyRunStatus"],
  closeTransport: () => void,
) {
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;

  const stop = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    inFlight = false;
  };

  const start = () => {
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      const activeRunId = currentRunId.current;
      if (!activeRunId || inFlight) return;
      inFlight = true;
      verifyRunStatus(activeRunId, false)
        .then((isActive) => {
          if (isActive === false && currentRunId.current === activeRunId) {
            closeTransport();
          }
        })
        .finally(() => {
          inFlight = false;
        });
    }, RUN_STATUS_WATCHDOG_INTERVAL_MS);
  };

  return { start, stop };
}
