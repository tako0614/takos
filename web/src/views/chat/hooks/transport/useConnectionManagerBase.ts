import type { Accessor, Setter } from "solid-js";
import type { TranslationKey } from "../../../../store/i18n.ts";
import { rpc, rpcJson, rpcPath } from "../../../../lib/rpc.ts";
import { createLatestRequest } from "../../../../lib/createLatestRequest.ts";
import type { Run } from "../../../../types/index.ts";
import { parseTimelineEventId } from "../../timeline.ts";
import {
  ACTIVE_RUN_STATUSES,
  EVENT_DISPATCH,
  parseEventData,
  TERMINAL_RUN_STATUSES,
  type WebSocketEventPayload,
} from "./useWsMessageProcessor.ts";

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

type MutableRefObject<T> = { current: T };

export const MAX_RECONNECT_ATTEMPTS = 8;
const RUN_STATUS_WATCHDOG_INTERVAL_MS = 8_000;

/**
 * WebSocket close codes:
 * - 1008 (Policy Violation) and 4401 (custom unauthorized) are the codes the
 *   gateway emits when the session is no longer authenticated. We treat any
 *   of these as "session expired" — stop reconnecting and bounce the user to
 *   the sign-in page.
 */
const AUTH_CLOSE_CODES: ReadonlySet<number> = new Set([1008, 4401, 401]);

/**
 * Path the app uses for sign-in. Hard-coded to avoid a circular import with
 * the router store.
 */
const SIGN_IN_PATH = "/signin";

/**
 * Inspect a close event for an auth signal. Falls back to scanning the close
 * reason for "401" / "unauthorized" because Workers gateways sometimes pack
 * the reason there instead of a numeric code.
 */
export function isAuthCloseEvent(
  event: { code?: number; reason?: string } | undefined,
): boolean {
  if (!event) return false;
  if (typeof event.code === "number" && AUTH_CLOSE_CODES.has(event.code)) {
    return true;
  }
  const reason = (event.reason ?? "").toLowerCase();
  return reason.includes("401") || reason.includes("unauthorized");
}

/**
 * Trigger a sign-in redirect. Implemented via `location.assign` because this
 * module is outside Solid component context (no `useNavigate` available).
 * Preserves the current path so the user can be returned after re-auth.
 */
export function redirectToSignIn(): void {
  try {
    const current =
      `${globalThis.location.pathname}${globalThis.location.search}`;
    const next = current && current !== SIGN_IN_PATH
      ? `${SIGN_IN_PATH}?next=${encodeURIComponent(current)}`
      : SIGN_IN_PATH;
    globalThis.location.assign(next);
  } catch {
    // location may be unavailable in test environments — fail closed.
  }
}

/**
 * Processor-related callbacks and refs provided by the message processor hook.
 * Grouped together to keep the top-level options interface small.
 */
export interface ConnectionProcessorDeps {
  setCurrentRun: Setter<Run | null>;
  setIsLoading: Setter<boolean>;
  setStreaming: Setter<
    import("../../chat-types.ts").ChatStreamingState
  >;
  resetStreamingState: () => void;
  appendTimelineEntry: (
    runId: string,
    eventType: string,
    payload: WebSocketEventPayload,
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
  handleWebSocketEventRef: MutableRefObject<
    (
      eventType: string,
      data: unknown,
      eventId?: number,
      sourceRunId?: string,
    ) => void
  >;
}

export interface ConnectionManagerOptions {
  requestScope: Accessor<unknown>;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
  isMountedRef: MutableRefObject<boolean>;
  startMessagePolling: (
    currentRunIdRef: MutableRefObject<string | null>,
  ) => void;
  stopMessagePolling: () => void;
  setError: (value: string | null) => void;
  currentRunIdRef: MutableRefObject<string | null>;
  lastEventIdRef: MutableRefObject<number>;
  processor: ConnectionProcessorDeps;
}

export interface ConnectionManagerResult {
  wsRef: MutableRefObject<WebSocket | null>;
  rootRunIdRef: MutableRefObject<string | null>;
  startWebSocket: (runId: string) => void;
  closeWebSocket: () => void;
  startWebSocketRef: MutableRefObject<(runId: string) => void>;
}

// ---------------------------------------------------------------------------
// Shared helpers (message processing & reconnection)
// ---------------------------------------------------------------------------

/**
 * Parse an incoming message JSON string, deduplicate by event ID,
 * detect event ID gaps, and dispatch to the event handler.
 *
 * `logPrefix` is used only for console messages (e.g. "[WS]" or "[SSE]").
 */
export function processIncomingMessage(
  rawData: string,
  runId: string,
  logPrefix: string,
  deps: {
    lastEventIdRef: MutableRefObject<number>;
    currentRunIdRef: MutableRefObject<string | null>;
    verifyRunStatus: (
      runId: string,
      refreshMessages?: boolean,
    ) => Promise<boolean | undefined>;
    handleWebSocketEventRef: MutableRefObject<
      (
        eventType: string,
        data: unknown,
        eventId?: number,
        sourceRunId?: string,
      ) => void
    >;
  },
): void {
  try {
    const message = JSON.parse(rawData) as {
      type: string;
      data?: unknown;
      eventId?: number;
      event_id?: string;
    };

    // Server-side heartbeats -- just a liveness signal.
    if (message.type === "heartbeat") {
      return;
    }

    const parsedEventId = parseTimelineEventId({
      id: message.eventId,
      event_id: message.event_id,
    });

    if (typeof parsedEventId === "number") {
      if (parsedEventId <= deps.lastEventIdRef.current) {
        return;
      }
      // Detect event ID gaps -- large gaps indicate possible event loss
      const gap = parsedEventId - deps.lastEventIdRef.current;
      if (gap > 5 && deps.lastEventIdRef.current > 0) {
        console.warn(
          `${logPrefix} Event ID gap detected: ${deps.lastEventIdRef.current} → ${parsedEventId} (gap=${gap})`,
        );
        if (deps.currentRunIdRef.current) {
          deps.verifyRunStatus(deps.currentRunIdRef.current);
        }
      }
      deps.lastEventIdRef.current = parsedEventId;
    }

    deps.handleWebSocketEventRef.current(
      message.type,
      message.data,
      parsedEventId,
      runId,
    );
  } catch (parseErr) {
    console.debug(`Invalid ${logPrefix} message:`, parseErr);
  }
}

/**
 * Optional close-event payload forwarded from transport `onClose` callbacks.
 * Kept minimal so that transports can synthesize it from `CloseEvent` (WS) or
 * from HTTP response headers (SSE).
 */
export interface TransportCloseInfo {
  code?: number;
  reason?: string;
}

/**
 * Handle a transport close event: check the run status and either call
 * handleRunCompleted or attempt reconnection with exponential backoff +
 * jitter. On auth-related close codes (401 / 1008 / 4401) we stop
 * reconnecting and redirect the user to sign in.
 *
 * `logPrefix` is used only for console messages (e.g. "WebSocket" or "SSE").
 */
export function handleTransportClose(
  savedRunId: string,
  logPrefix: string,
  deps: {
    isCurrent: () => boolean;
    isMountedRef: MutableRefObject<boolean>;
    currentRunIdRef: MutableRefObject<string | null>;
    reconnectAttemptsRef: MutableRefObject<number>;
    startWebSocketRef: MutableRefObject<(runId: string) => void>;
    handleRunCompletedRef: MutableRefObject<
      (run?: Partial<Run>, sessionId?: string | null) => Promise<void>
    >;
    setIsLoading: Setter<boolean>;
    setCurrentRun: Setter<Run | null>;
    setError: (value: string | null) => void;
    t: (
      key: TranslationKey,
      params?: Record<string, string | number>,
    ) => string;
  },
  closeInfo?: TransportCloseInfo,
): void {
  const isCurrent = () => deps.isMountedRef.current && !!savedRunId &&
    deps.currentRunIdRef.current === savedRunId && deps.isCurrent();
  if (!isCurrent()) return;

  // Auth-expired close: stop reconnecting and bounce to sign-in. The server
  // has already torn down the session; further reconnects will just spin.
  if (isAuthCloseEvent(closeInfo)) {
    console.warn(
      `${logPrefix} closed with auth signal (code=${closeInfo?.code}); redirecting to sign-in.`,
    );
    deps.setIsLoading(false);
    deps.setCurrentRun(null);
    deps.setError(deps.t("networkError"));
    redirectToSignIn();
    return;
  }

  const attemptReconnect = () => {
    if (!isCurrent()) return;
    deps.reconnectAttemptsRef.current++;
    if (
      deps.reconnectAttemptsRef.current <= MAX_RECONNECT_ATTEMPTS &&
      isCurrent()
    ) {
      // Exponential backoff + full jitter to avoid thundering herd on
      // gateway restart: 2^n * 1000ms + random 0-1000ms, capped at ~30s.
      const base = Math.pow(2, deps.reconnectAttemptsRef.current - 1) * 1000;
      const jitter = Math.random() * 1000;
      const delay = Math.min(base + jitter, 30_000);
      setTimeout(() => {
        if (isCurrent()) {
          deps.startWebSocketRef.current(savedRunId);
        }
      }, delay);
    } else if (isCurrent()) {
      deps.setIsLoading(false);
      deps.setCurrentRun(null);
      deps.setError(deps.t("networkError"));
    }
  };

  (async () => {
    try {
      const res = await rpcPath(rpc, "runs", ":id").$get({
        param: { id: savedRunId },
      });
      if (!isCurrent()) return;
      // 401 on the status check is also an auth signal — treat the same.
      if (res.status === 401) {
        console.warn(
          `${logPrefix} run-status check returned 401; redirecting to sign-in.`,
        );
        deps.setIsLoading(false);
        deps.setCurrentRun(null);
        deps.setError(deps.t("networkError"));
        redirectToSignIn();
        return;
      }
      const data = await rpcJson<{ run: Run }>(res, { isCurrent });
      if (!isCurrent() || data.run?.id !== savedRunId) return;
      const status = data.run?.status;

      if (status && TERMINAL_RUN_STATUSES.has(status)) {
        deps.handleRunCompletedRef.current(
          data.run,
          data.run?.session_id ?? undefined,
        );
      } else if (status && ACTIVE_RUN_STATUSES.has(status)) {
        attemptReconnect();
      }
    } catch (statusErr) {
      if (!isCurrent()) return;
      console.error(
        `Failed to check run status after ${logPrefix} close:`,
        statusErr,
      );
      attemptReconnect();
    }
  })();
}

/**
 * Deps needed to build the run-event-dispatch handler. This is the
 * {@link ConnectionProcessorDeps} surface plus the options-level refs/callbacks
 * the handler reads (everything except the per-caller `closeWebSocket`, which is
 * passed separately so each manager can bind its own transport teardown).
 */
export interface RunEventHandlerDeps extends ConnectionProcessorDeps {
  isMountedRef: MutableRefObject<boolean>;
  currentRunIdRef: MutableRefObject<string | null>;
  lastEventIdRef: MutableRefObject<number>;
  setError: (value: string | null) => void;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
}

/**
 * Assign the incoming-event dispatch handler to `deps.handleWebSocketEventRef`.
 *
 * The handler parses the event payload, resolves the run id, upserts run meta,
 * then dispatches to the matching {@link EVENT_DISPATCH} entry with the full
 * handler context. `closeWebSocket` is a parameter rather than part of `deps`
 * so the base manager can bind its own transport teardown while the fallback
 * wrapper binds one that closes both WS and SSE — the one behavioural
 * difference between the two managers.
 */
export function bindRunEventHandler(
  deps: RunEventHandlerDeps,
  closeWebSocket: () => void,
): void {
  const {
    verifyRunStatus,
    upsertRunMeta,
    handleWebSocketEventRef,
    handleRunCompletedRef,
    setCurrentRun,
    setStreaming,
    setIsLoading,
    resetStreamingState,
    appendTimelineEntry,
    isMountedRef,
    currentRunIdRef,
    lastEventIdRef,
    setError,
    t,
  } = deps;

  handleWebSocketEventRef.current = (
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
        isMountedRef,
        currentRunIdRef,
        lastEventIdRef,
        handleWebSocketEventRef,
        handleRunCompletedRef,
        setCurrentRun,
        setStreaming,
        setIsLoading,
        setError,
        closeWebSocket,
        resetStreamingState,
        appendTimelineEntry,
        t,
      });
    }
  };
}

// ---------------------------------------------------------------------------
// Transport setup context -- kept minimal.
// Transports receive pre-bound helpers instead of raw deps.
// ---------------------------------------------------------------------------

/**
 * Context passed to the transport-specific `setupTransport` callback.
 *
 * - `onMessage(data)` handles dedup, gap detection, and event dispatch.
 * - `onClose()` checks run status and reconnects with backoff.
 * - `onOpen()` resets reconnect counter and starts message polling.
 * - `runId` and `lastEventId` are needed for URL construction.
 * - `wsRef` is exposed for interface compatibility (WS manager sets it).
 */
export interface TransportSetupContext {
  runId: string;
  lastEventId: number;
  wsRef: MutableRefObject<WebSocket | null>;
  /** Call when a message arrives from the transport. Handles dedup + dispatch. */
  onMessage: (rawData: string) => void;
  /**
   * Call when the transport connection closes. Handles status check +
   * reconnect.
   *
   * `closeInfo` is optional and lets the transport forward auth-close signals
   * (WebSocket `CloseEvent.code` / `.reason`) so the base can stop
   * reconnecting and trigger a sign-in redirect.
   */
  onClose: (closeInfo?: TransportCloseInfo) => void;
  /** Call when the transport connection opens. Resets reconnect counter + starts polling. */
  onOpen: () => void;
}

// ---------------------------------------------------------------------------
// Base hook
// ---------------------------------------------------------------------------

/**
 * Shared base hook for both WS and SSE connection managers.
 *
 * The `setupTransport` callback receives a minimal context with pre-bound
 * helpers. It must open the transport connection and manage its lifecycle.
 */
export function useConnectionManagerBase(
  options: ConnectionManagerOptions,
  setupTransport: (ctx: TransportSetupContext) => void,
  cleanupTransport: () => void,
): ConnectionManagerResult {
  const {
    requestScope,
    t,
    isMountedRef,
    startMessagePolling,
    stopMessagePolling,
    setError,
    currentRunIdRef,
    lastEventIdRef,
    processor,
  } = options;

  const {
    setCurrentRun,
    setIsLoading,
    setStreaming,
    resetStreamingState,
    appendTimelineEntry,
    verifyRunStatus,
    upsertRunMeta,
    handleRunCompletedRef,
    handleWebSocketEventRef,
  } = processor;

  const wsRef: MutableRefObject<WebSocket | null> = { current: null };
  const rootRunIdRef: MutableRefObject<string | null> = { current: null };
  const reconnectAttemptsRef: MutableRefObject<number> = { current: 0 };
  const runStatusWatchdogRef: MutableRefObject<
    ReturnType<typeof setInterval> | null
  > = { current: null };
  const runStatusWatchdogInFlightRef: MutableRefObject<boolean> = {
    current: false,
  };
  const startWebSocketRef: MutableRefObject<(runId: string) => void> = {
    current: () => {},
  };
  const transportRequests = createLatestRequest();

  const stopConnection = (): void => {
    transportRequests.next();
    stopMessagePolling();
    if (runStatusWatchdogRef.current) {
      clearInterval(runStatusWatchdogRef.current);
      runStatusWatchdogRef.current = null;
    }
    runStatusWatchdogInFlightRef.current = false;
    cleanupTransport();
  };

  const closeWebSocket = (): void => {
    stopConnection();
    reconnectAttemptsRef.current = 0;
  };

  // Assign event handler implementations to the refs on every call.
  bindRunEventHandler(
    {
      verifyRunStatus,
      upsertRunMeta,
      handleWebSocketEventRef,
      handleRunCompletedRef,
      setCurrentRun,
      setIsLoading,
      setStreaming,
      resetStreamingState,
      appendTimelineEntry,
      isMountedRef,
      currentRunIdRef,
      lastEventIdRef,
      setError,
      t,
    },
    closeWebSocket,
  );

  startWebSocketRef.current = (runId: string) => {
    const previousRunId = currentRunIdRef.current;
    if (previousRunId !== runId) {
      lastEventIdRef.current = 0;
      rootRunIdRef.current = runId;
      reconnectAttemptsRef.current = 0;
    }

    // A retry replaces the transport while retaining this Run's retry budget.
    stopConnection();
    currentRunIdRef.current = runId;
    const scope = requestScope();
    const claim = transportRequests.claim(() => isMountedRef.current &&
      requestScope() === scope && currentRunIdRef.current === runId);

    // Build pre-bound helpers so transports don't need raw deps
    const onMessage = (rawData: string) => {
      processIncomingMessage(rawData, runId, "[Transport]", {
        lastEventIdRef,
        currentRunIdRef,
        verifyRunStatus,
        handleWebSocketEventRef,
      });
    };

    const onClose = (closeInfo?: TransportCloseInfo) => {
      handleTransportClose(
        runId,
        "Transport",
        {
          isCurrent: claim.won,
          isMountedRef,
          currentRunIdRef,
          reconnectAttemptsRef,
          startWebSocketRef,
          handleRunCompletedRef,
          setIsLoading,
          setCurrentRun,
          setError,
          t,
        },
        closeInfo,
      );
    };

    const onOpen = () => {
      reconnectAttemptsRef.current = 0;
      startMessagePolling(currentRunIdRef);
      if (runStatusWatchdogRef.current) {
        clearInterval(runStatusWatchdogRef.current);
      }
      runStatusWatchdogRef.current = setInterval(() => {
        const activeRunId = currentRunIdRef.current;
        if (!activeRunId || runStatusWatchdogInFlightRef.current) return;
        runStatusWatchdogInFlightRef.current = true;
        verifyRunStatus(activeRunId, false)
          .then((isActive) => {
            if (isActive === false && currentRunIdRef.current === activeRunId) {
              closeWebSocket();
            }
          })
          .finally(() => {
            runStatusWatchdogInFlightRef.current = false;
          });
      }, RUN_STATUS_WATCHDOG_INTERVAL_MS);
    };

    setupTransport({
      runId,
      lastEventId: lastEventIdRef.current,
      wsRef,
      onMessage,
      onClose,
      onOpen,
    });
  };

  // Stable wrapper that delegates to the ref
  const startWebSocket = (runId: string): void => {
    startWebSocketRef.current(runId);
  };

  return {
    wsRef,
    rootRunIdRef,
    startWebSocket,
    closeWebSocket,
    startWebSocketRef,
  };
}
