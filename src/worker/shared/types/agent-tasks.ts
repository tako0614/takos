import type { AgentTaskStatus } from "../../../contracts/public/shared/agent-task-types.ts";

export type {
  AgentTask,
  AgentTaskBase,
  AgentTaskPriority,
  AgentTaskResumeTarget,
  AgentTaskRunSummary,
  AgentTaskStatus,
} from "../../../contracts/public/shared/agent-task-types.ts";

/**
 * Narrow subset of {@link AgentTaskStatus} for the terminal states tracked
 * by the `completedAt` timestamp in the route handlers. Excludes
 * `"cancelled"` because cancellation goes through a separate accounting
 * path that does not stamp `completedAt`.
 */
export type TerminalAgentTaskStatus = Extract<
  AgentTaskStatus,
  "completed" | "failed"
>;
