import type { Run } from "../../types/index.ts";

type RunStatus = Run["status"];

const RUN_STATUS_KIND = {
  pending: "active",
  queued: "active",
  running: "active",
  completed: "terminal",
  failed: "terminal",
  cancelled: "terminal",
} as const satisfies Record<RunStatus, "active" | "terminal">;

export type RunTerminalStatus = {
  [Status in RunStatus]: (typeof RUN_STATUS_KIND)[Status] extends "terminal"
    ? Status
    : never;
}[RunStatus];

export function isRunStatus(status: unknown): status is RunStatus {
  return typeof status === "string" && Object.hasOwn(RUN_STATUS_KIND, status);
}

export function isActiveRunStatus(status: unknown): boolean {
  return isRunStatus(status) && RUN_STATUS_KIND[status] === "active";
}

export function isTerminalRunStatus(status: unknown): status is RunTerminalStatus {
  return isRunStatus(status) && RUN_STATUS_KIND[status] === "terminal";
}
