export type CloudflareApiRequest = Readonly<{
  method: "GET";
  path: string;
  query?: Readonly<Record<string, string>>;
  cloudflareApiTokenFile: string;
}>;

export type CloudflareApiResponse = Readonly<{
  status: number;
  body: unknown;
}>;

export type CloudflareListPagination = "numbered" | "cursor";

export type CloudflareListResult = Readonly<
  | { status: "complete"; rows: readonly Readonly<Record<string, unknown>>[] }
  | { status: "indeterminate" }
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasAsciiControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f);
  });
}

type ApiEnvelope = Readonly<{
  success?: boolean;
  errors?: unknown;
  messages?: unknown;
  result?: unknown;
  result_info?: Readonly<Record<string, unknown>>;
}>;

export function envelope(response: CloudflareApiResponse): ApiEnvelope | null {
  return typeof response.body === "object" && response.body !== null
    ? response.body as ApiEnvelope
    : null;
}

function resultRows(value: unknown): readonly Record<string, unknown>[] | null {
  const rows: unknown[] | null = Array.isArray(value)
    ? value as unknown[]
    : typeof value === "object" && value !== null &&
        Array.isArray((value as Record<string, unknown>).items)
      ? (value as Record<string, unknown>).items as unknown[]
      : null;
  if (
    !rows ||
    rows.some((row) => typeof row !== "object" || row === null || Array.isArray(row))
  ) return null;
  return rows as Record<string, unknown>[];
}

export const CLOUDFLARE_COMPLETE_LIST = {
  pageSize: 100,
  maxPages: 100,
  maxRows: 10_000,
  stableScans: 2,
} as const;

/**
 * Reads one complete, bounded Cloudflare list without relying on a CLI's
 * display limit. Authority-sensitive callers opt in to the exact V4 envelope;
 * older absence endpoints share the same bounded traversal while retaining
 * their historically looser envelope compatibility.
 */
export async function listCloudflareApiRows(
  api: (request: CloudflareApiRequest) => Promise<CloudflareApiResponse>,
  input: Readonly<{
    tokenFile: string;
    path: string;
    pagination: CloudflareListPagination;
    resultShape: "array" | "items";
    exactEnvelope: boolean;
  }>,
): Promise<CloudflareListResult> {
  const rows: Record<string, unknown>[] = [];
  const seenPageTokens = new Set<string>();
  let page = 1;
  let pageToken: string | undefined;
  let expectedTotalCount: number | undefined;
  let expectedTotalPages: number | undefined;

  for (
    let requestCount = 0;
    requestCount < CLOUDFLARE_COMPLETE_LIST.maxPages;
    requestCount += 1
  ) {
    let response: CloudflareApiResponse;
    try {
      response = await api({
        method: "GET",
        path: input.path,
        query: {
          per_page: String(CLOUDFLARE_COMPLETE_LIST.pageSize),
          ...(input.pagination === "cursor"
            ? (pageToken === undefined ? {} : { page_token: pageToken })
            : { page: String(page) }),
        },
        cloudflareApiTokenFile: input.tokenFile,
      });
    } catch {
      return { status: "indeterminate" };
    }

    const body = envelope(response);
    if (
      response.status !== 200 ||
      !body ||
      body.success !== true ||
      (input.exactEnvelope &&
        (!Array.isArray(body.errors) || !Array.isArray(body.messages))) ||
      !Object.prototype.hasOwnProperty.call(body, "result") ||
      !isRecord(body.result_info)
    ) {
      return { status: "indeterminate" };
    }
    const pageRows = input.resultShape === "items"
      ? isRecord(body.result) && Array.isArray(body.result.items)
        ? resultRows(body.result)
        : null
      : Array.isArray(body.result)
        ? resultRows(body.result)
        : null;
    if (
      pageRows === null ||
      pageRows.length > CLOUDFLARE_COMPLETE_LIST.pageSize ||
      rows.length + pageRows.length > CLOUDFLARE_COMPLETE_LIST.maxRows
    ) {
      return { status: "indeterminate" };
    }
    rows.push(...pageRows);

    const info = body.result_info;
    if (input.pagination === "cursor") {
      if (
        info.count !== undefined &&
        (typeof info.count !== "number" ||
          !Number.isSafeInteger(info.count) ||
          info.count !== pageRows.length)
      ) {
        return { status: "indeterminate" };
      }
      const nextToken = info.next_page_token;
      if (nextToken === undefined || nextToken === null) {
        return { status: "complete", rows };
      }
      if (
        typeof nextToken !== "string" ||
        nextToken.length === 0 ||
        nextToken.length > 2_048 ||
        hasAsciiControlCharacter(nextToken) ||
        seenPageTokens.has(nextToken)
      ) {
        return { status: "indeterminate" };
      }
      seenPageTokens.add(nextToken);
      pageToken = nextToken;
      continue;
    }

    const numeric = (name: string): number | undefined => {
      const value = info[name];
      return typeof value === "number" && Number.isSafeInteger(value)
        ? value
        : undefined;
    };
    const observedPage = numeric("page");
    const observedPerPage = numeric("per_page");
    const observedCount = numeric("count");
    const totalCount = numeric("total_count");
    const totalPages = numeric("total_pages");
    if (
      totalPages === undefined ||
      totalPages < 0 ||
      totalPages > CLOUDFLARE_COMPLETE_LIST.maxPages ||
      (input.exactEnvelope &&
        (observedPage !== page ||
          observedPerPage !== CLOUDFLARE_COMPLETE_LIST.pageSize ||
          observedCount !== pageRows.length ||
          totalCount === undefined ||
          totalCount < 0))
    ) {
      return { status: "indeterminate" };
    }
    if (expectedTotalPages === undefined) {
      expectedTotalPages = totalPages;
      expectedTotalCount = totalCount;
    } else if (
      totalPages !== expectedTotalPages ||
      (input.exactEnvelope && totalCount !== expectedTotalCount)
    ) {
      return { status: "indeterminate" };
    }
    if (totalPages === 0) {
      return page === 1 && rows.length === 0 &&
          (!input.exactEnvelope || expectedTotalCount === 0)
        ? { status: "complete", rows }
        : { status: "indeterminate" };
    }
    if (page > totalPages) return { status: "indeterminate" };
    if (page < totalPages) {
      page += 1;
      continue;
    }
    if (input.exactEnvelope && rows.length !== expectedTotalCount) {
      return { status: "indeterminate" };
    }
    return { status: "complete", rows };
  }
  return { status: "indeterminate" };
}
