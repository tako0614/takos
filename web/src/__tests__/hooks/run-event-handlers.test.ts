import { test } from "bun:test";
import { deepStrictEqual as assertEquals } from "node:assert/strict";
import { createSignal } from "solid-js";
import type { Run } from "../../types/index.ts";
import type { ChatStreamingState } from "../../views/chat/chat-types.ts";
import {
  bindRunEventHandler,
  type RunEventHandlerOptions,
} from "../../views/chat/hooks/transport/runEventHandlers.ts";

function createDispatchFixture() {
  const [streaming, setStreaming] = createSignal<ChatStreamingState>({
    thinking: "Working...",
    toolCalls: [{
      id: "tc-1",
      name: "tool",
      arguments: {},
      status: "running",
    }],
    currentMessage: null,
  });
  const calls: unknown[][] = [];
  const [, setCurrentRun] = createSignal<Run | null>(null);
  const [, setIsLoading] = createSignal(true);
  const options: RunEventHandlerOptions = {
    isMountedRef: { current: true },
    currentRunIdRef: { current: "root-run" },
    lastEventIdRef: { current: 0 },
    setError: (value) => calls.push(["error", value]),
    t: (key) => key === "timelineThinking" ? "考え中..." : key,
    processor: {
      verifyRunStatus: async (id) => {
        calls.push(["verify", id]);
        return true;
      },
      handleRunEventRef: { current: () => {} },
      handleRunCompletedRef: {
        current: async (run, sessionId) => {
          calls.push(["complete", run?.id, sessionId]);
        },
      },
      setCurrentRun,
      setIsLoading,
      setStreaming,
      resetStreamingState: () => calls.push(["reset"]),
      upsertRunMeta: (run) => calls.push(["upsert", run.id]),
      appendTimelineEntry: (runId, type, _payload, eventId) =>
        calls.push(["append", runId, type, eventId]),
    },
  };
  bindRunEventHandler(options, () => calls.push(["close"]));
  return {
    dispatch: options.processor.handleRunEventRef.current,
    streaming,
    calls,
    lastEventIdRef: options.lastEventIdRef,
  };
}

test("thinking events use translated fallback text", () => {
  const { dispatch, streaming } = createDispatchFixture();
  dispatch("thinking", {});
  assertEquals(streaming().thinking, "考え中...");
});

test("message events clear live tool calls when final content arrives", () => {
  const { dispatch, streaming, calls } = createDispatchFixture();
  dispatch("message", '{"content":"done"}', 3, "root-run");
  assertEquals(streaming(), {
    currentMessage: "done",
    thinking: null,
    toolCalls: [],
  });
  assertEquals(calls, [["append", "root-run", "message", 3]]);
});

test("error events surface an error, complete the run, and append to the timeline in order", () => {
  const { dispatch, calls } = createDispatchFixture();
  dispatch("error", { error: "boom", session_id: "session-1" }, 8);
  assertEquals(calls, [
    ["error", "boom"],
    ["complete", undefined, "session-1"],
    ["append", "root-run", "error", 8],
  ]);
});

test("run failure uses payload identity before the source and closes only for the primary run", () => {
  const { dispatch, calls } = createDispatchFixture();
  dispatch("run.failed", { run: { id: "child-run" }, error: "child failure" }, 9, "root-run");
  dispatch("run.failed", { error: "root failure" }, 10, "root-run");
  assertEquals(calls, [
    ["upsert", "child-run"],
    ["append", "child-run", "run.failed", 9],
    ["close"],
    ["reset"],
    ["error", "root failure"],
    ["append", "root-run", "run.failed", 10],
  ]);
});

test("replay verifies the active run and skips events through the current cursor", async () => {
  const { dispatch, calls, lastEventIdRef } = createDispatchFixture();
  dispatch("connected", { lastEventId: 2 });
  dispatch("replay", { events: [
    { id: 2, type: "progress", data: {} },
    { event_id: "3", type: "progress", data: {} },
    { id: 4, type: "message", data: { content: "done" } },
  ] });
  await Promise.resolve();
  assertEquals(calls, [
    ["verify", "root-run"],
    ["verify", "root-run"],
    ["append", "root-run", "progress", 3],
    ["append", "root-run", "message", 4],
  ]);
  assertEquals(lastEventIdRef.current, 4);
});
