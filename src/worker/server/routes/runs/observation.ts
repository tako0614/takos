import type { Env, RunStatus } from "../../../shared/types/index.ts";
import {
  loadRunObservation,
  type FormattedRunEvent,
  type RunObservation,
} from "../../../application/services/execution/run-observation.ts";
import { isRunTerminalStatus } from "../../../application/services/run-notifier/run-events-contract.ts";

export {
  deriveRunStatusFromTimelineEvents,
  loadRunObservation,
  type FormattedRunEvent,
  type RunObservation,
} from "../../../application/services/execution/run-observation.ts";

const SSE_POLL_INTERVAL_MS = 1000;
const SSE_HEARTBEAT_INTERVAL_MS = 15_000;
const sseEncoder = new TextEncoder();

function encodeSseFrame(lines: string[]): Uint8Array {
  return sseEncoder.encode(`${lines.join("\n")}\n`);
}

function formatSseComment(comment: string): Uint8Array {
  return encodeSseFrame([`: ${comment}`, ""]);
}

function formatRunSseEvent(event: FormattedRunEvent): Uint8Array {
  const dataLines = event.data.split(/\r?\n/);
  return encodeSseFrame([
    `id: ${event.id}`,
    `event: ${event.type}`,
    ...dataLines.map((line) => `data: ${line}`),
    "",
  ]);
}

export function createPollingRunObservationStream(
  source: (afterEventId: number) => Promise<RunObservation>,
  initialLastEventId: number,
  options?: {
    pollIntervalMs?: number;
    heartbeatIntervalMs?: number;
    authorize?: () => Promise<boolean>;
  },
): ReadableStream<Uint8Array> {
  const pollIntervalMs = options?.pollIntervalMs ?? SSE_POLL_INTERVAL_MS;
  const heartbeatIntervalMs = options?.heartbeatIntervalMs ??
    SSE_HEARTBEAT_INTERVAL_MS;
  let closed = false;
  let sleepTimer: ReturnType<typeof setTimeout> | undefined;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      let lastEventId = initialLastEventId;
      let lastHeartbeatAt = Date.now();

      const close = () => {
        if (closed) return;
        closed = true;
        if (sleepTimer) {
          clearTimeout(sleepTimer);
          sleepTimer = undefined;
        }
        controller.close();
      };

      const sleep = (ms: number) =>
        new Promise<void>((resolve) => {
          sleepTimer = setTimeout(() => {
            sleepTimer = undefined;
            resolve();
          }, ms);
        });

      void (async () => {
        controller.enqueue(formatSseComment("connected"));

        while (!closed) {
          if (options?.authorize && !(await options.authorize())) {
            close();
            return;
          }
          if (closed) return;
          const observation = await source(lastEventId);
          if (closed) return;
          if (options?.authorize && !(await options.authorize())) {
            close();
            return;
          }
          if (closed) return;

          if (observation.events.length > 0) {
            for (const event of observation.events) {
              lastEventId = event.id;
              controller.enqueue(formatRunSseEvent(event));
            }
            lastHeartbeatAt = Date.now();
            if (isRunTerminalStatus(observation.runStatus)) {
              close();
              return;
            }
            continue;
          }

          if (isRunTerminalStatus(observation.runStatus)) {
            close();
            return;
          }

          const now = Date.now();
          if (now - lastHeartbeatAt >= heartbeatIntervalMs) {
            controller.enqueue(formatSseComment("heartbeat"));
            lastHeartbeatAt = now;
          }

          await sleep(pollIntervalMs);
        }
      })().catch((error) => {
        if (!closed) {
          controller.error(error);
        }
      });
    },
    cancel() {
      closed = true;
      if (sleepTimer) {
        clearTimeout(sleepTimer);
        sleepTimer = undefined;
      }
    },
  });
}

export function createRunObservationSseStream(
  env: Env,
  runId: string,
  fallbackStatus: RunStatus,
  lastEventId: number,
  options?: {
    pollIntervalMs?: number;
    heartbeatIntervalMs?: number;
    authorize?: () => Promise<boolean>;
  },
): ReadableStream<Uint8Array> {
  return createPollingRunObservationStream(
    (afterEventId) =>
      loadRunObservation(env, runId, fallbackStatus, afterEventId),
    lastEventId,
    options,
  );
}
