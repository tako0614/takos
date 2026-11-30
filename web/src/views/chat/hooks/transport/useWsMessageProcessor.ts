import { type Accessor, createEffect, createSignal, onCleanup, type Setter } from "solid-js";
import type { TranslationKey } from "../../../../store/i18n.ts";
import { rpc, rpcJson, rpcPath } from "../../../../lib/rpc.ts";
import { createLatestRequest } from "../../../../lib/createLatestRequest.ts";
import type { UseMessagePollingResult } from "./useMessagePolling.ts";
import type {
  Run,
  ThreadHistoryFocus,
  ThreadHistoryRunNode,
  ThreadHistoryTaskContext,
} from "../../../../types/index.ts";
import type {
  ChatRunArtifactMap,
  ChatRunMetaMap,
  ChatStreamingState,
  ChatTimelineEntry,
} from "../../chat-types.ts";
import {
  normalizeTimelineEventType,
  parseEventData,
  summarizeEvent,
  type WebSocketEventPayload,
} from "../../timeline.ts";

// Re-export from wsEventHandlers for consumers that import from this module
export {
  ACTIVE_RUN_STATUSES,
  EVENT_DISPATCH,
  type EventHandlerContext,
  getRunStatusFromPayload,
  resolveThinkingText,
  TERMINAL_RUN_STATUSES,
  VALID_RUN_STATUSES,
} from "./wsEventHandlers.ts";

import { ACTIVE_RUN_STATUSES, TERMINAL_RUN_STATUSES } from "./wsEventHandlers.ts";

export {
  parseEventData,
  type WebSocketEventPayload,
} from "../../timeline.ts";

type MutableRefObject<T> = { current: T };

export const EMPTY_STREAMING: ChatStreamingState = {
  thinking: null,
  toolCalls: [],
  currentMessage: null,
};

export interface UseWsMessageProcessorOptions {
  requestScope: Accessor<unknown>;
  currentRunIdRef: MutableRefObject<string | null>;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
  isMountedRef: MutableRefObject<boolean>;
  fetchMessages: UseMessagePollingResult["fetchMessages"];
  setError: (value: string | null) => void;
  fetchSessionDiff: (sessionId: string) => Promise<void>;
}

export interface UseWsMessageProcessorResult {
  currentRun: Run | null;
  setCurrentRun: Setter<Run | null>;
  isLoading: boolean;
  setIsLoading: Setter<boolean>;
  streaming: ChatStreamingState;
  setStreaming: Setter<ChatStreamingState>;
  resetStreamingState: () => void;
  timelineEntries: ChatTimelineEntry[];
  runMetaById: ChatRunMetaMap;
  runMetaRef: MutableRefObject<ChatRunMetaMap>;
  artifactsByRunId: ChatRunArtifactMap;
  historyFocus: ThreadHistoryFocus | null;
  taskContext: ThreadHistoryTaskContext | null;
  resetTimeline: () => void;
  applyHistorySnapshot: (snapshot: {
    runs: ThreadHistoryRunNode[];
    focus: ThreadHistoryFocus | null;
    taskContext: ThreadHistoryTaskContext | null;
  }) => void;
  mergeHistorySnapshot: (snapshot: {
    runs: ThreadHistoryRunNode[];
    focus: ThreadHistoryFocus | null;
    taskContext: ThreadHistoryTaskContext | null;
  }) => void;
  upsertRunMeta: (run: Partial<Run> & { id: string }) => void;
  appendTimelineEntry: (
    runId: string,
    eventType: string,
    payload: WebSocketEventPayload,
    eventId?: number,
    createdAt?: number,
  ) => void;
  /** Undefined means retired, unavailable, or invalid; it is not terminal evidence. */
  verifyRunStatus: (
    runId: string,
    refreshMessages?: boolean,
  ) => Promise<boolean | undefined>;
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
  runEventCursorRef: MutableRefObject<Map<string, number>>;
}

export function useWsMessageProcessor({
  requestScope,
  currentRunIdRef,
  t,
  isMountedRef,
  fetchMessages,
  setError: _setError,
  fetchSessionDiff,
}: UseWsMessageProcessorOptions): UseWsMessageProcessorResult {
  const [currentRun, setCurrentRun] = createSignal<Run | null>(null);
  const [isLoading, setIsLoading] = createSignal(false);
  const [streaming, setStreaming] = createSignal<ChatStreamingState>(
    EMPTY_STREAMING,
  );
  const [timelineEntries, setTimelineEntries] = createSignal<
    ChatTimelineEntry[]
  >([]);
  const [runMetaById, setRunMetaById] = createSignal<ChatRunMetaMap>({});
  const [artifactsByRunId, setArtifactsByRunId] = createSignal<
    ChatRunArtifactMap
  >({});
  const [historyFocus, setHistoryFocus] = createSignal<
    ThreadHistoryFocus | null
  >(null);
  const [taskContext, setTaskContext] = createSignal<
    ThreadHistoryTaskContext | null
  >(null);

  const runEventCursorRef: MutableRefObject<Map<string, number>> = {
    current: new Map(),
  };
  const runMetaRef: MutableRefObject<ChatRunMetaMap> = { current: {} };
  const statusRequests = createLatestRequest();
  createEffect(() => {
    requestScope();
    statusRequests.next();
  });
  onCleanup(() => { statusRequests.next(); });

  const handleRunCompletedRef: MutableRefObject<
    (run?: Partial<Run>, sessionId?: string | null) => Promise<void>
  > = {
    current: async () => {},
  };
  const handleWebSocketEventRef: MutableRefObject<
    (
      eventType: string,
      data: unknown,
      eventId?: number,
      sourceRunId?: string,
    ) => void
  > = { current: () => {} };

  const resetStreamingState = (): void => {
    setStreaming(EMPTY_STREAMING);
  };

  const resetTimeline = (): void => {
    runEventCursorRef.current = new Map();
    runMetaRef.current = {};
    setTimelineEntries([]);
    setRunMetaById({});
    setArtifactsByRunId({});
    setHistoryFocus(null);
    setTaskContext(null);
  };

  const applyHistorySnapshot = (snapshot: {
    runs: ThreadHistoryRunNode[];
    focus: ThreadHistoryFocus | null;
    taskContext: ThreadHistoryTaskContext | null;
  }): void => {
    runEventCursorRef.current = new Map();
    runMetaRef.current = {};

    const nextRunMeta: ChatRunMetaMap = {};
    const nextArtifacts: ChatRunArtifactMap = {};
    const nextTimelineEntries: ChatTimelineEntry[] = [];

    for (const node of snapshot.runs) {
      nextRunMeta[node.run.id] = {
        runId: node.run.id,
        parentRunId: node.run.parent_run_id,
        agentType: node.run.agent_type,
        status: node.run.status,
      };

      nextArtifacts[node.run.id] = node.artifacts;

      for (const event of node.events) {
        const payload = parseEventData(event.data);
        const normalizedType = normalizeTimelineEventType(event.type);
        const summary = summarizeEvent(normalizedType, payload, t);
        nextTimelineEntries.push({
          key: `${node.run.id}:${event.id}`,
          seq: event.id,
          runId: node.run.id,
          type: normalizedType,
          eventId: event.id,
          message: summary.message,
          detail: summary.detail,
          failed: summary.failed,
          createdAt: Date.parse(event.created_at),
        });
        const previous = runEventCursorRef.current.get(node.run.id) ?? 0;
        if (event.id > previous) {
          runEventCursorRef.current.set(node.run.id, event.id);
        }
      }
    }

    nextTimelineEntries.sort((a, b) => (
      a.createdAt === b.createdAt ? a.seq - b.seq : a.createdAt - b.createdAt
    ));

    runMetaRef.current = nextRunMeta;
    setRunMetaById(nextRunMeta);
    setArtifactsByRunId(nextArtifacts);
    setTimelineEntries(nextTimelineEntries);
    setHistoryFocus(snapshot.focus);
    setTaskContext(snapshot.taskContext);
  };

  const mergeHistorySnapshot = (snapshot: {
    runs: ThreadHistoryRunNode[];
    focus: ThreadHistoryFocus | null;
    taskContext: ThreadHistoryTaskContext | null;
  }): void => {
    const nextRunMeta: ChatRunMetaMap = { ...runMetaRef.current };
    const nextArtifacts: ChatRunArtifactMap = { ...artifactsByRunId() };
    const nextTimelineEntries: ChatTimelineEntry[] = [];

    for (const node of snapshot.runs) {
      nextRunMeta[node.run.id] = {
        runId: node.run.id,
        parentRunId: node.run.parent_run_id,
        agentType: node.run.agent_type,
        status: node.run.status,
      };
      nextArtifacts[node.run.id] = node.artifacts;

      for (const event of node.events) {
        const payload = parseEventData(event.data);
        const normalizedType = normalizeTimelineEventType(event.type);
        const summary = summarizeEvent(normalizedType, payload, t);
        nextTimelineEntries.push({
          key: `${node.run.id}:${event.id}`,
          seq: event.id,
          runId: node.run.id,
          type: normalizedType,
          eventId: event.id,
          message: summary.message,
          detail: summary.detail,
          failed: summary.failed,
          createdAt: Date.parse(event.created_at),
        });
        const previous = runEventCursorRef.current.get(node.run.id) ?? 0;
        if (event.id > previous) {
          runEventCursorRef.current.set(node.run.id, event.id);
        }
      }
    }

    runMetaRef.current = nextRunMeta;
    setRunMetaById(nextRunMeta);
    setArtifactsByRunId(nextArtifacts);
    setTimelineEntries((prev) => {
      const existingKeys = new Set(prev.map((entry) => entry.key));
      const merged = [...prev];
      for (const entry of nextTimelineEntries) {
        if (!existingKeys.has(entry.key)) {
          existingKeys.add(entry.key);
          merged.push(entry);
        }
      }
      merged.sort((a, b) => (
        a.createdAt === b.createdAt ? a.seq - b.seq : a.createdAt - b.createdAt
      ));
      return merged;
    });
    if (snapshot.focus) {
      setHistoryFocus(snapshot.focus);
    }
    if (snapshot.taskContext) {
      setTaskContext(snapshot.taskContext);
    }
  };

  const upsertRunMeta = (run: Partial<Run> & { id: string }) => {
    setRunMetaById((prev) => {
      const next: ChatRunMetaMap = {
        ...prev,
        [run.id]: {
          runId: run.id,
          parentRunId: typeof run.parent_run_id === "string"
            ? run.parent_run_id
            : (prev[run.id]?.parentRunId ?? null),
          agentType: typeof run.agent_type === "string"
            ? run.agent_type
            : (prev[run.id]?.agentType ?? "default"),
          status: run.status ?? prev[run.id]?.status ?? "queued",
        },
      };
      runMetaRef.current = next;
      return next;
    });
  };

  const appendTimelineEntry = (
    runId: string,
    eventType: string,
    payload: WebSocketEventPayload,
    eventId?: number,
    createdAt?: number,
  ) => {
    const normalizedType = normalizeTimelineEventType(eventType);
    const summary = summarizeEvent(normalizedType, payload, t);
    const timestamp = createdAt ?? Date.now();
    const key = typeof eventId === "number"
      ? `${runId}:${eventId}`
      : `${runId}:${normalizedType}:${timestamp}`;

    if (typeof eventId === "number") {
      const previous = runEventCursorRef.current.get(runId) ?? 0;
      if (eventId > previous) {
        runEventCursorRef.current.set(runId, eventId);
      }
      // Bound the cursor map WITHOUT dropping a still-active run's cursor.
      // Map keys are insertion-ordered, so evicting the oldest-inserted entry
      // could drop a long-lived active run while keeping short idle ones; its
      // cursor would then fall back to `?? 0` and replay the run's entire event
      // history on the next event/reconnect. Evict only runs no longer present on
      // the timeline (the current run is always kept).
      if (runEventCursorRef.current.size > 100) {
        const active = new Set(timelineEntries().map((e) => e.runId));
        active.add(runId);
        for (const cursorRunId of runEventCursorRef.current.keys()) {
          if (runEventCursorRef.current.size <= 100) break;
          if (!active.has(cursorRunId)) {
            runEventCursorRef.current.delete(cursorRunId);
          }
        }
      }
    }

    setTimelineEntries((prev) => {
      if (prev.some((entry) => entry.key === key)) {
        return prev;
      }
      const entry = {
        key,
        seq: typeof eventId === "number" ? eventId : timestamp,
        runId,
        type: normalizedType,
        eventId,
        message: summary.message,
        detail: summary.detail,
        failed: summary.failed,
        createdAt: timestamp,
      };
      // Optimization: skip sort if new entry goes at the end (common case --
      // event IDs and timestamps are monotonically increasing)
      const last = prev[prev.length - 1];
      if (
        !last || timestamp > last.createdAt ||
        (timestamp === last.createdAt && entry.seq >= last.seq)
      ) {
        return [...prev, entry];
      }
      const next = [...prev, entry];
      next.sort((a, b) => (
        a.createdAt === b.createdAt ? a.seq - b.seq : a.createdAt - b.createdAt
      ));
      return next;
    });
  };

  const verifyRunStatus = async (
    runId: string,
    refreshMessages = true,
  ): Promise<boolean | undefined> => {
    const scope = requestScope();
    const claim = statusRequests.claim(() => isMountedRef.current &&
      requestScope() === scope && currentRunIdRef.current === runId);
    try {
      const res = await rpcPath(rpc, "runs", ":id").$get({
        param: { id: runId },
      });
      const data = await rpcJson<{ run: Run }>(res, { isCurrent: claim.won });
      if (!claim.won()) return undefined;
      if (!data.run || data.run.id !== runId ||
        !(ACTIVE_RUN_STATUSES.has(data.run.status) || TERMINAL_RUN_STATUSES.has(data.run.status))) return undefined;
      const status = data.run?.status;
      if (data.run) {
        upsertRunMeta(data.run);
      }
      const isActive = !!status && ACTIVE_RUN_STATUSES.has(status);

      if (!isActive) {
        setIsLoading(false);
        setCurrentRun(null);
        resetStreamingState();
        // Note: closeWebSocket is called by the caller (connection manager)
        // after verifyRunStatus returns false
        fetchMessages();
        const sessionId = data.run?.session_id ?? undefined;
        if (sessionId) {
          fetchSessionDiff(sessionId);
        }
      } else if (refreshMessages) {
        fetchMessages();
      }
      return isActive;
    } catch {
      return undefined;
    }
  };

  return {
    get currentRun() {
      return currentRun();
    },
    setCurrentRun,
    get isLoading() {
      return isLoading();
    },
    setIsLoading,
    get streaming() {
      return streaming();
    },
    setStreaming,
    resetStreamingState,
    get timelineEntries() {
      return timelineEntries();
    },
    get runMetaById() {
      return runMetaById();
    },
    runMetaRef,
    get artifactsByRunId() {
      return artifactsByRunId();
    },
    get historyFocus() {
      return historyFocus();
    },
    get taskContext() {
      return taskContext();
    },
    resetTimeline,
    applyHistorySnapshot,
    mergeHistorySnapshot,
    upsertRunMeta,
    appendTimelineEntry,
    verifyRunStatus,
    handleRunCompletedRef,
    handleWebSocketEventRef,
    runEventCursorRef,
  };
}
