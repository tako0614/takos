import { isInvalidArrayBufferError } from "../../../shared/utils/db-guards.ts";
import { logWarn } from "../../../shared/utils/logger.ts";

export async function withDrizzleInvalidArrayBufferFallback<T>(
  description: string,
  drizzleOp: () => Promise<T>,
  fallbackOp: () => Promise<T>,
): Promise<T> {
  try {
    return await drizzleOp();
  } catch (error) {
    if (!isInvalidArrayBufferError(error)) {
      throw error;
    }

    logWarn(
      `Falling back to SQL binding for ${description} after invalid array buffer error`,
      { module: "services/runs/create-thread-run-store" },
    );
    return fallbackOp();
  }
}
