import type {
  ArtifactType,
  Run,
  ThreadHistoryArtifactSummary,
  ThreadHistoryChildRunSummary,
  ThreadHistoryEvent,
  ThreadHistoryRunNode,
} from "../../../shared/types/index.ts";
import { textDate } from "../../../shared/utils/db-guards.ts";

export type RunHistoryArtifactRow = {
  id: string;
  runId: string;
  type: string;
  title: string | null;
  fileId: string | null;
  createdAt: string | Date;
};

export type RunHistoryEventRow = {
  id: number;
  runId: string;
  type: string;
  data: string;
  createdAt: string | Date;
};

function toHistoryArtifact(
  row: RunHistoryArtifactRow,
): ThreadHistoryArtifactSummary {
  return {
    id: row.id,
    run_id: row.runId,
    type: row.type as ArtifactType,
    title: row.title,
    file_id: row.fileId,
    created_at: textDate(row.createdAt),
  };
}

function toHistoryEvent(row: RunHistoryEventRow): ThreadHistoryEvent {
  return {
    id: row.id,
    run_id: row.runId,
    type: row.type,
    data: row.data,
    created_at: textDate(row.createdAt),
  };
}

function toChildRunSummary(run: Run): ThreadHistoryChildRunSummary {
  return {
    run_id: run.id,
    thread_id: run.thread_id,
    child_thread_id: run.child_thread_id,
    status: run.status,
    agent_type: run.agent_type,
    created_at: run.created_at,
    completed_at: run.completed_at,
  };
}

/** Project the scoped runs and ordered enrichment rows into history display order. */
export function projectThreadHistoryRunNodes(
  runsNewestFirst: readonly { id: string; run: Run }[],
  artifactRows: readonly RunHistoryArtifactRow[],
  eventRows: readonly RunHistoryEventRow[],
): ThreadHistoryRunNode[] {
  const artifactsByRunId = new Map<string, ThreadHistoryArtifactSummary[]>();
  for (const row of artifactRows) {
    const artifact = toHistoryArtifact(row);
    const list = artifactsByRunId.get(artifact.run_id) ?? [];
    list.push(artifact);
    artifactsByRunId.set(artifact.run_id, list);
  }

  const eventsByRunId = new Map<string, ThreadHistoryEvent[]>();
  for (const row of eventRows) {
    const event = toHistoryEvent(row);
    const list = eventsByRunId.get(event.run_id) ?? [];
    list.push(event);
    eventsByRunId.set(event.run_id, list);
  }

  const childRunsByParentId = new Map<string, ThreadHistoryChildRunSummary[]>();
  const filteredRunsById = new Map(
    runsNewestFirst.map((candidate) => [candidate.id, candidate.run]),
  );
  for (const { run } of runsNewestFirst) {
    if (!run.parent_run_id) {
      continue;
    }
    const parent = filteredRunsById.get(run.parent_run_id);
    if (!parent) {
      continue;
    }
    if (run.thread_id === parent.thread_id && !run.child_thread_id) {
      continue;
    }
    const list = childRunsByParentId.get(parent.id) ?? [];
    list.push(toChildRunSummary(run));
    childRunsByParentId.set(parent.id, list);
  }

  return runsNewestFirst
    .slice()
    .reverse()
    .map(({ run }) => {
      const runEvents = eventsByRunId.get(run.id) ?? [];
      const runArtifacts = artifactsByRunId.get(run.id) ?? [];
      const latestEventAt = runEvents[runEvents.length - 1]?.created_at ??
        run.completed_at ??
        run.started_at ??
        run.created_at;
      const childRuns = childRunsByParentId.get(run.id) ?? [];
      const uniqueChildThreadIds = Array.from(
        new Set(
          childRuns
            .map((child) => child.child_thread_id)
            .filter((value): value is string => !!value),
        ),
      );

      return {
        run,
        artifact_count: runArtifacts.length,
        latest_event_at: latestEventAt,
        artifacts: runArtifacts,
        events: runEvents,
        child_thread_id: uniqueChildThreadIds.length === 1
          ? uniqueChildThreadIds[0]
          : null,
        child_run_count: childRuns.length,
        child_runs: childRuns,
      };
    });
}
