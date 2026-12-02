/** Names shared by Worker dispatch and the queue topology generator. */
export const WORKER_QUEUE_SUFFIXES = Object.freeze({
  runs_dlq: "runs-dlq",
  runs: "runs",
  index_jobs_dlq: "index-jobs-dlq",
  index_jobs: "index-jobs",
  notification_push_dlq: "notification-push-dlq",
  notification_push: "notification-push",
} as const);

export type WorkerQueueKind = keyof typeof WORKER_QUEUE_SUFFIXES;

const delimitedQueueSuffixes = Object.entries(WORKER_QUEUE_SUFFIXES).map(
  ([kind, suffix]) => [kind as WorkerQueueKind, `-${suffix}`] as const,
);
const STAGING_SUFFIX = /-staging$/i;

export function normalizeWorkerQueueName(queueName: string): string {
  return queueName.replace(STAGING_SUFFIX, "");
}

export function classifyWorkerQueueName(
  queueName: string,
): WorkerQueueKind | null {
  const normalized = normalizeWorkerQueueName(queueName);
  for (const [kind, suffix] of delimitedQueueSuffixes) {
    if (normalized.endsWith(suffix)) return kind;
  }
  return null;
}
