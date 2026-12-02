import { strict as assert, deepStrictEqual as assertEquals } from "node:assert/strict";
import {
  looksLikeWrappedConnectionMessage,
  SSE_RUN_EVENT_TYPES,
  wrapSseMessage,
} from "../../views/chat/hooks/transport/useSseConnectionManager.ts";
import { test } from "bun:test";

test("useSseConnectionManager helpers - register named SSE run events", () => {
  assertEquals(SSE_RUN_EVENT_TYPES, [
    "connected",
    "replay",
    "subscribed",
    "run_status",
    "started",
    "thinking",
    "tool_call",
    "tool_result",
    "progress",
    "completed",
    "error",
    "cancelled",
    "run.failed",
  ]);
});

test("useSseConnectionManager helpers - wraps named events with event id", () => {
  const wrapped = wrapSseMessage(
    "tool_call",
    JSON.stringify({ tool: "fs" }),
    "42",
  );
  const parsed = JSON.parse(wrapped) as {
    type: string;
    data: string;
    eventId?: number;
    event_id?: string;
  };

  assertEquals(parsed, {
    type: "tool_call",
    data: JSON.stringify({ tool: "fs" }),
    eventId: 42,
    event_id: "42",
  });
});

test("useSseConnectionManager helpers - keeps already wrapped message payloads intact", () => {
  const wrappedMessage = JSON.stringify({
    type: "completed",
    data: { status: "done" },
    event_id: "99",
  });

  assert(looksLikeWrappedConnectionMessage(wrappedMessage));
  assertEquals(wrapSseMessage("message", wrappedMessage, "99"), wrappedMessage);
});
