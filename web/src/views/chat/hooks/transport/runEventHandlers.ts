import type { Setter } from "solid-js";
import type { Run } from "../../../../types/index.ts";
import type { TranslationKey } from "../../../../store/i18n.ts";
import type { ChatStreamingState } from "../../chat-types.ts";
import {
  parseEventData,
  parseTimelineEventId,
  type RunEventPayload,
  TERMINAL_RUN_STATUSES,
} from "../../timeline.ts";

type MutableRefObject<T> = { current: T };

const VALID_RUN_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
]);

export const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "queued",
  "running",
]);

function getRunStatusFromPayload(
  payload: RunEventPayload,
): Run["status"] | null {
  const status = payload.status ?? payload.run?.status;
  if (status && VALID_RUN_STATUSES.has(status)) {
    return status as Run["status"];
  }
  return null;
}

function resolveThinkingText(
  payload: RunEventPayload,
  t: EventHandlerContext["t"],
): string {
  return payload.message || payload.content || payload.text ||
    t("timelineThinking");
}

interface RunEventProcessor {
  setCurrentRun: Setter<Run | null>;
  setIsLoading: Setter<boolean>;
  setStreaming: Setter<ChatStreamingState>;
  resetStreamingState: () => void;
  appendTimelineEntry: (
    runId: string,
    eventType: string,
    payload: RunEventPayload,
    eventId?: number,
    createdAt?: number,
  ) => void;
  verifyRunStatus: (
    runId: string,
    refreshMessages?: boolean,
  ) => Promise<boolean | undefined>;
  upsertRunMeta: (run: Partial<Run> & { id: string }) => void;
  handleRunCompletedRef: MutableRefObject<
    (run?: Partial<Run>, sessionId?: string | null) => Promise<void>
  >;
  handleRunEventRef: MutableRefObject<
    (
      eventType: string,
      data: unknown,
      eventId?: number,
      sourceRunId?: string,
    ) => void
  >;
}

export interface RunEventHandlerOptions {
  processor: RunEventProcessor;
  isMountedRef: MutableRefObject<boolean>;
  currentRunIdRef: MutableRefObject<string | null>;
  lastEventIdRef: MutableRefObject<number>;
  setError: (value: string | null) => void;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
}

interface EventHandlerContext
  extends Omit<RunEventHandlerOptions, "processor">,
    Omit<RunEventProcessor, "upsertRunMeta"> {
  payload: RunEventPayload;
  runId: string;
  eventId: number | undefined;
  eventType: string;
  isPrimaryRun: boolean;
  closeTransport: () => void;
}

function handleConnectedEvent(ctx: EventHandlerContext): void {
  const { payload, lastEventIdRef, currentRunIdRef, verifyRunStatus } = ctx;
  if (
    typeof payload.lastEventId === "number" &&
    payload.lastEventId > lastEventIdRef.current
  ) {
    lastEventIdRef.current = payload.lastEventId;
  }
  if (currentRunIdRef.current) {
    verifyRunStatus(currentRunIdRef.current);
  }
}

function handleReplayEvent(ctx: EventHandlerContext): void {
  const {
    payload,
    currentRunIdRef,
    lastEventIdRef,
    verifyRunStatus,
    isMountedRef,
    handleRunEventRef,
  } = ctx;
  if (!currentRunIdRef.current) return;

  const replayRunId = currentRunIdRef.current;
  verifyRunStatus(replayRunId)
    .then((isActive) => {
      if (!isMountedRef.current) return;
      if (!replayRunId || currentRunIdRef.current !== replayRunId) return;
      if (!isActive || !payload.events) return;

      for (const event of payload.events) {
        const replayEventId = parseTimelineEventId(event);
        if (typeof replayEventId === "number") {
          if (replayEventId <= lastEventIdRef.current) continue;
          lastEventIdRef.current = replayEventId;
        }
        handleRunEventRef.current(
          event.type,
          event.data,
          replayEventId,
          replayRunId,
        );
      }
    })
    .catch((err) => {
      console.error(
        "[takos-ui] verifyRunStatus failed during replay",
        err,
      );
    });
}

function handleRunStatusEvent(ctx: EventHandlerContext): void {
  const {
    payload,
    isPrimaryRun,
    runId,
    eventType,
    eventId,
    setCurrentRun,
    handleRunCompletedRef,
    appendTimelineEntry,
  } = ctx;

  if (isPrimaryRun) {
    const runStatus = getRunStatusFromPayload(payload);
    if (payload.run) {
      setCurrentRun((prev) =>
        prev
          ? { ...prev, ...payload.run, status: runStatus ?? prev.status }
          : prev
      );
    } else if (runStatus) {
      setCurrentRun((prev) => (prev ? { ...prev, status: runStatus } : prev));
    }
    if (runStatus && TERMINAL_RUN_STATUSES.has(runStatus)) {
      handleRunCompletedRef.current(
        payload.run,
        payload.run?.session_id ?? payload.session_id ?? undefined,
      );
    }
  }
  appendTimelineEntry(runId, eventType, payload, eventId);
}

function handleStartedEvent(ctx: EventHandlerContext): void {
  if (ctx.isPrimaryRun) {
    ctx.setStreaming((prev) => ({ ...prev, toolCalls: [] }));
  }
  ctx.appendTimelineEntry(ctx.runId, ctx.eventType, ctx.payload, ctx.eventId);
}

function handleThinkingEvent(ctx: EventHandlerContext): void {
  if (ctx.isPrimaryRun) {
    const text = resolveThinkingText(ctx.payload, ctx.t);
    ctx.setStreaming((prev) => ({ ...prev, thinking: text }));
  }
  ctx.appendTimelineEntry(ctx.runId, ctx.eventType, ctx.payload, ctx.eventId);
}

function handleToolCallEvent(ctx: EventHandlerContext): void {
  const {
    payload,
    isPrimaryRun,
    setStreaming,
    runId,
    eventType,
    eventId,
    appendTimelineEntry,
  } = ctx;
  if (isPrimaryRun) {
    setStreaming((prev) => ({
      ...prev,
      toolCalls: [
        ...prev.toolCalls,
        {
          id: payload.id || payload.tool_call_id || `tc-${Date.now()}`,
          name: payload.name || payload.tool || "unknown",
          arguments: payload.arguments || payload.args || {},
          status: "running",
          startedAt: Date.now(),
        },
      ],
    }));
  }
  appendTimelineEntry(runId, eventType, payload, eventId);
}

function handleToolResultEvent(ctx: EventHandlerContext): void {
  const {
    payload,
    isPrimaryRun,
    setStreaming,
    runId,
    eventType,
    eventId,
    appendTimelineEntry,
  } = ctx;
  if (isPrimaryRun) {
    setStreaming((prev) => ({
      ...prev,
      toolCalls: prev.toolCalls.map((tc) =>
        tc.id === payload.tool_call_id || tc.id === payload.id
          ? {
            ...tc,
            result: payload.result || payload.output,
            error: payload.error,
            status: payload.error ? ("error" as const) : ("completed" as const),
          }
          : tc
      ),
    }));
  }
  appendTimelineEntry(runId, eventType, payload, eventId);
}

function handleProgressEvent(ctx: EventHandlerContext): void {
  const {
    payload,
    isPrimaryRun,
    setStreaming,
    runId,
    eventType,
    eventId,
    appendTimelineEntry,
  } = ctx;
  if (isPrimaryRun && (payload.message || payload.content)) {
    setStreaming((prev) => ({
      ...prev,
      thinking: payload.message || payload.content || prev.thinking,
    }));
  }
  appendTimelineEntry(runId, eventType, payload, eventId);
}

function handleMessageEvent(ctx: EventHandlerContext): void {
  if (ctx.isPrimaryRun) {
    ctx.setStreaming((prev) => ({
      ...prev,
      currentMessage: ctx.payload.content || ctx.payload.text || null,
      thinking: null,
      toolCalls: [],
    }));
  }
  ctx.appendTimelineEntry(ctx.runId, ctx.eventType, ctx.payload, ctx.eventId);
}

function handleTerminalEvent(ctx: EventHandlerContext): void {
  if (ctx.isPrimaryRun) {
    ctx.handleRunCompletedRef.current(
      ctx.payload.run,
      ctx.payload.run?.session_id ?? ctx.payload.session_id ?? undefined,
    );
  }
  ctx.appendTimelineEntry(ctx.runId, ctx.eventType, ctx.payload, ctx.eventId);
}

function handleErrorEvent(ctx: EventHandlerContext): void {
  if (ctx.isPrimaryRun) {
    ctx.setError(
      ctx.payload.error || ctx.payload.message || ctx.t("networkError"),
    );
    ctx.handleRunCompletedRef.current(
      ctx.payload.run,
      ctx.payload.run?.session_id ?? ctx.payload.session_id ?? undefined,
    );
  }
  ctx.appendTimelineEntry(ctx.runId, ctx.eventType, ctx.payload, ctx.eventId);
}

function handleRunFailedEvent(ctx: EventHandlerContext): void {
  if (ctx.isPrimaryRun) {
    ctx.setIsLoading(false);
    ctx.setCurrentRun(null);
    ctx.closeTransport();
    ctx.resetStreamingState();
    ctx.setError(ctx.payload.error || ctx.t("networkError"));
  }
  ctx.appendTimelineEntry(ctx.runId, ctx.eventType, ctx.payload, ctx.eventId);
}

type EventHandler = (ctx: EventHandlerContext) => void;

const EVENT_DISPATCH: Record<string, EventHandler> = {
  connected: handleConnectedEvent,
  replay: handleReplayEvent,
  subscribed: () => {},
  run_status: handleRunStatusEvent,
  started: handleStartedEvent,
  thinking: handleThinkingEvent,
  tool_call: handleToolCallEvent,
  tool_result: handleToolResultEvent,
  progress: handleProgressEvent,
  message: handleMessageEvent,
  completed: handleTerminalEvent,
  error: handleErrorEvent,
  cancelled: handleTerminalEvent,
  "run.failed": handleRunFailedEvent,
};

export const RUN_EVENT_TYPES: readonly string[] = Object.keys(EVENT_DISPATCH);

/** Bind dispatch to the caller's teardown of the active transports. */
export function bindRunEventHandler(
  { processor, isMountedRef, currentRunIdRef, lastEventIdRef, setError, t }:
    RunEventHandlerOptions,
  closeTransport: () => void,
): void {
  const {
    upsertRunMeta,
    handleRunEventRef,
    verifyRunStatus,
    handleRunCompletedRef,
    setCurrentRun,
    setStreaming,
    setIsLoading,
    resetStreamingState,
    appendTimelineEntry,
  } = processor;

  handleRunEventRef.current = (
    eventType: string,
    data: unknown,
    eventId?: number,
    sourceRunId?: string,
  ) => {
    const payload = parseEventData(data);
    const runId = payload.run?.id || sourceRunId || currentRunIdRef.current ||
      "";
    if (!runId) return;
    const isPrimaryRun = runId === currentRunIdRef.current;
    if (payload.run?.id) {
      upsertRunMeta(payload.run as Partial<Run> & { id: string });
    }

    const handler = EVENT_DISPATCH[eventType];
    if (handler) {
      handler({
        payload,
        runId,
        eventId,
        eventType,
        isPrimaryRun,
        verifyRunStatus,
        handleRunCompletedRef,
        setCurrentRun,
        setStreaming,
        setIsLoading,
        resetStreamingState,
        appendTimelineEntry,
        isMountedRef,
        currentRunIdRef,
        lastEventIdRef,
        handleRunEventRef,
        setError,
        closeTransport,
        t,
      });
    }
  };
}
