export type LocalKvRecord = {
  value: string;
  expiration?: number;
  metadata?: unknown;
};

export type LocalKvPutOptions = {
  expirationTtl?: number;
  expiration?: number;
  metadata?: unknown;
};

export function createLocalKvRecord(
  value: string,
  options?: LocalKvPutOptions,
): LocalKvRecord {
  return {
    value,
    expiration: options?.expiration
      ? options.expiration * 1000
      : options?.expirationTtl
      ? Date.now() + options.expirationTtl * 1000
      : undefined,
    metadata: options?.metadata,
  };
}

export function isLocalKvRecordExpired(record: LocalKvRecord): boolean {
  return !!record.expiration && Date.now() >= record.expiration;
}

export function readLocalKvValue<T>(
  record: LocalKvRecord,
  arg: unknown,
): T | string | ArrayBuffer | ReadableStream {
  const type = typeof arg === "string"
    ? arg
    : typeof arg === "object" && arg &&
        "type" in (arg as Record<string, unknown>)
    ? (arg as { type?: string }).type ?? "text"
    : "text";

  if (type === "json") return JSON.parse(record.value) as T;
  if (type === "arrayBuffer") {
    return new TextEncoder().encode(record.value).buffer;
  }
  if (type === "stream") return new Blob([record.value]).stream();
  return record.value;
}

// Each adapter selects and orders its candidate records before projecting the page.
export function projectLocalKvPage<Metadata>(
  entries: Array<[string, LocalKvRecord]>,
  offset: number,
  limit: number,
) {
  const page = entries.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  return {
    keys: page.map(([name, record]) => ({
      name,
      expiration: record.expiration
        ? Math.floor(record.expiration / 1000)
        : undefined,
      metadata: record.metadata as Metadata,
    })),
    list_complete: nextOffset >= entries.length,
    cursor: nextOffset >= entries.length ? "" : String(nextOffset),
    cacheStatus: null,
  };
}
