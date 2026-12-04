import type { Run } from "../../types/index.ts";
import type {
  ChatRunMetaMap,
  ChatTimelineEntry,
  ChatTimelineEventType,
} from "./chat-types.ts";
import { isActiveRunStatus } from "./run-status.ts";
import {
  getTerminalRunStatusFromTimelineEvent,
  parseEventData,
} from "./timeline.ts";

export interface PersistentRunActivityGroup {
  runId: string;
  status: Run["status"];
  entries: ChatTimelineEntry[];
  createdAt: number;
}

const PERSISTED_ACTIVITY_TYPES: ReadonlySet<ChatTimelineEventType> = new Set([
  "thinking",
  "progress",
  "tool_call",
  "tool_result",
  "error",
  "cancelled",
  "run.failed",
]);

export function isPersistentRunActivityEntry(
  entry: ChatTimelineEntry,
): boolean {
  return PERSISTED_ACTIVITY_TYPES.has(entry.type);
}

function deriveTerminalStatusFromEntries(
  entries: ChatTimelineEntry[],
): Run["status"] | null {
  let status: Run["status"] | null = null;
  for (const entry of entries) {
    const terminal = getTerminalRunStatusFromTimelineEvent(
      entry.type,
      parseEventData({ message: entry.message, error: entry.detail }),
    );
    if (terminal) {
      status = terminal;
    }
  }
  return status;
}

export function buildPersistentRunActivityGroups(
  entries: ChatTimelineEntry[],
  runMetaById: ChatRunMetaMap,
): PersistentRunActivityGroup[] {
  return sortRunActivityGroups(
    collectRunActivityGroups(entries, runMetaById, { includeActive: false }),
  );
}

export function buildActiveRunActivityGroups(
  entries: ChatTimelineEntry[],
  runMetaById: ChatRunMetaMap,
): PersistentRunActivityGroup[] {
  return sortRunActivityGroups(
    collectRunActivityGroups(entries, runMetaById, { includeActive: true }),
  ).filter((group) => isActiveRunStatus(group.status));
}

export function buildRunActivityProjection(
  entries: ChatTimelineEntry[],
  runMetaById: ChatRunMetaMap,
) {
  const groups = collectRunActivityGroups(entries, runMetaById, {
    includeActive: true,
  });
  const persistent = sortRunActivityGroups(
    groups.filter((group) => !isActiveRunStatus(group.status)),
  );
  const restoredActive = sortRunActivityGroups(groups).filter((group) =>
    isActiveRunStatus(group.status)
  );
  return { persistent, restoredActive };
}

function collectRunActivityGroups(
  entries: ChatTimelineEntry[],
  runMetaById: ChatRunMetaMap,
  options: { includeActive: boolean },
): PersistentRunActivityGroup[] {
  const entriesByRunId = new Map<string, ChatTimelineEntry[]>();
  for (const entry of entries) {
    const list = entriesByRunId.get(entry.runId) ?? [];
    list.push(entry);
    entriesByRunId.set(entry.runId, list);
  }

  const groups: PersistentRunActivityGroup[] = [];
  for (const [runId, runEntries] of entriesByRunId) {
    const activityEntries = runEntries.filter(isPersistentRunActivityEntry);
    if (activityEntries.length === 0) {
      continue;
    }

    const metaStatus = runMetaById[runId]?.status;
    const derivedTerminalStatus = deriveTerminalStatusFromEntries(runEntries);
    const status = derivedTerminalStatus ?? metaStatus ?? "running";

    if (!options.includeActive && isActiveRunStatus(status)) {
      continue;
    }

    activityEntries.sort((a, b) =>
      a.createdAt === b.createdAt ? a.seq - b.seq : a.createdAt - b.createdAt
    );
    groups.push({
      runId,
      status,
      entries: activityEntries,
      createdAt: activityEntries[0]?.createdAt ?? 0,
    });
  }

  return groups;
}

function sortRunActivityGroups(
  groups: PersistentRunActivityGroup[],
): PersistentRunActivityGroup[] {
  return groups.sort((a, b) =>
    a.createdAt === b.createdAt
      ? a.runId.localeCompare(b.runId)
      : a.createdAt - b.createdAt
  );
}
