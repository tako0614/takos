/** HTTP headers and responses shared by Durable Objects and their callers. */

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const INTERNAL_ONLY_HEADERS = [
  "X-Takos-Internal",
  "X-Takos-Internal-Marker",
  "X-WS-Auth-Validated",
  "X-WS-User-Id",
  "X-WS-Run-Id",
] as const;

/**
 * Build a sanitized header record for Durable Object requests.
 * Strips internal-only headers and applies trusted overrides.
 */
export function buildSanitizedDOHeaders(
  source: HeadersInit | undefined,
  trustedOverrides: Record<string, string>,
): Record<string, string> {
  const headers = new Headers(source);
  for (const name of INTERNAL_ONLY_HEADERS) headers.delete(name);
  for (const [key, value] of Object.entries(trustedOverrides)) {
    headers.set(key, value);
  }
  const result: Record<string, string> = {};
  headers.forEach((v, k) => {
    result[k] = v;
  });
  return result;
}
