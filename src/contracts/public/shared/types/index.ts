// Public DTO contract surface consumed by the web SPA via the
// `takos-api-contract/shared/types` alias.
//
// This barrel re-exports the DTO subset the browser SPA uses from adjacent
// shared contract modules. Add a symbol below only when the SPA needs it.

export type {
  AgentTaskBase,
  AgentTaskPriority,
  AgentTaskResumeTarget,
  AgentTaskRunSummary,
  AgentTaskStatus,
} from "../agent-task-types.ts";

export type { User } from "../user-types.ts";

export type { Memory, Reminder } from "../memory-types.ts";

export type {
  Run,
  ToolExecution,
} from "../run-types.ts";

export type { Space } from "../workspace-types.ts";
export {
  MAX_WORKSPACE_DESCRIPTION_CHARACTERS,
  MAX_WORKSPACE_ID_CHARACTERS,
  MAX_WORKSPACE_NAME_CHARACTERS,
  MAX_WORKSPACE_SLUG_CHARACTERS,
} from "../workspace-types.ts";

export type {
  SpaceStorageFile,
  SpaceStorageFileType,
} from "../storage-types.ts";

export type {
  ThreadHistoryArtifactSummary,
  ThreadHistoryChildRunSummary,
  ThreadHistoryEvent,
  ThreadHistoryFocus,
  ThreadHistoryQuery,
  ThreadHistoryResponse,
  ThreadHistoryRunNode,
  ThreadHistoryTaskContext,
  ThreadTimelineQuery,
  ThreadTimelineResponse,
} from "../thread-history-types.ts";

export type {
  Message,
  Thread,
  ThreadCreateRequest,
  ThreadMessageCreateRequest,
  ThreadUpdateRequest,
} from "../thread-types.ts";

export type {
  ThreadShareRecord,
} from "../thread-share-types.ts";
