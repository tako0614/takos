import {
  cleanupDeadSessions,
  runSnapshotGcBatch,
} from "./index.ts";
import { runR2OrphanedObjectGcBatch } from "../r2/orphaned-object-gc.ts";
import { runWorkflowArtifactGcBatch } from "../execution/workflow-storage.ts";
import { processFeaturedAppPreinstallJobs } from "../source/featured-apps/featured-app-preinstall-jobs.ts";
import { pruneStaleNotificationPushers } from "../notifications/mobile-push-delivery.ts";
import { logInfo } from "../../../shared/utils/logger.ts";

export const scheduledMaintenanceJobs = {
  cleanupDeadSessions,
  runR2OrphanedObjectGcBatch,
  runSnapshotGcBatch,
  runWorkflowArtifactGcBatch,
  processFeaturedAppPreinstallJobs,
  pruneStaleNotificationPushers,
  logInfo,
};
