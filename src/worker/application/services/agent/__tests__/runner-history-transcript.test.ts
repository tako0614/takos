import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "../agent-models.ts";
import {
  groupCoherentHistoryCandidates,
  isValidToolCallsArray,
  projectConversationHistory,
  type ConversationHistoryCandidate,
} from "../conversation-history-projection.ts";

function candidate(
  sequence: number,
  msg: AgentMessage,
): ConversationHistoryCandidate {
  return { sequence, msg, tokens: 1 };
}

describe("provider-coherent conversation history", () => {
  test("canonical tool calls require non-empty ids/names and object arguments", () => {
    expect(
      isValidToolCallsArray([
        { id: "call-1", name: "read", arguments: { path: "/tmp" } },
      ]),
    ).toBe(true);
    expect(
      isValidToolCallsArray([
        { id: "", name: "read", arguments: { path: "/tmp" } },
      ]),
    ).toBe(false);
    expect(
      isValidToolCallsArray([
        { id: "call-1", name: "read", arguments: [] },
      ]),
    ).toBe(false);
  });

  test("keeps a parallel tool exchange as one indivisible group", () => {
    const groups = groupCoherentHistoryCandidates([
      candidate(1, { role: "user", content: "do both" }),
      candidate(2, {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "call-a", name: "read_a", arguments: {} },
          { id: "call-b", name: "read_b", arguments: {} },
        ],
      }),
      candidate(3, {
        role: "tool",
        content: "b",
        tool_call_id: "call-b",
      }),
      candidate(4, {
        role: "tool",
        content: "a",
        tool_call_id: "call-a",
      }),
      candidate(5, { role: "assistant", content: "done" }),
    ]);

    expect(groups.map((group) => group.map((entry) => entry.sequence))).toEqual([
      [1],
      [2, 3, 4],
      [5],
    ]);
  });

  test("drops orphan results and incomplete empty tool calls", () => {
    const groups = groupCoherentHistoryCandidates([
      candidate(1, {
        role: "tool",
        content: "orphan",
        tool_call_id: "old",
      }),
      candidate(2, {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "call-a", name: "read_a", arguments: {} },
          { id: "call-b", name: "read_b", arguments: {} },
        ],
      }),
      candidate(3, {
        role: "tool",
        content: "only a",
        tool_call_id: "call-a",
      }),
      candidate(4, { role: "user", content: "continue" }),
    ]);

    expect(groups.flat().map((entry) => entry.sequence)).toEqual([4]);
  });

  test("retains text but strips calls from an incomplete assistant exchange", () => {
    const groups = groupCoherentHistoryCandidates([
      candidate(1, {
        role: "assistant",
        content: "I started checking.",
        tool_calls: [{ id: "call-a", name: "read_a", arguments: {} }],
      }),
      candidate(2, { role: "user", content: "new request" }),
    ]);

    expect(groups[0][0].msg).toEqual({
      role: "assistant",
      content: "I started checking.",
    });
    expect(groups[1][0].sequence).toBe(2);
  });
});

test("the retained history and retrieval bounds come from the same projection", () => {
  const older = {
    id: "older-message",
    role: "user",
    content: "earlier work",
    toolCalls: null,
    toolCallId: null,
    metadata: "{}",
    sequence: 3,
    terminalWitness: 0,
  };
  const latest = {
    ...older,
    id: "latest-message",
    content: "continue with the draft",
    sequence: 5,
  };

  const projected = projectConversationHistory([older, latest], 1);

  expect(projected.agentMessages).toEqual([
    { role: "user", content: latest.content },
  ]);
  expect(projected.recentMessageCount).toBe(1);
  expect(projected.lastUserQuery).toBe(latest.content);
  expect(projected.oldestRecentSequence).toBe(5);
  expect([...projected.excludeSequences]).toEqual([3, 5]);
});
