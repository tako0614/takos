export function rethrowNotificationStorageError(
  error: unknown,
  fallbackTable: string,
): never {
  const message = error instanceof Error ? error.message : String(error);
  if (!message.includes("no such table")) throw error;

  const detail = error instanceof Error ? error.message : String(error);
  const table = detail.match(/no such table:?\s*([A-Za-z0-9_]+)/i)?.[1] ??
    fallbackTable;
  throw new Error(
    `[notifications] Required table "${table}" is missing. Apply notification migrations before using notifications.`,
  );
}
