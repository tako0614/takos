import type { HonoRequest } from "hono";

export function readSseLastEventId(
  request: Pick<HonoRequest, "header" | "query">,
): number | undefined {
  const raw = request.header("Last-Event-ID") ?? request.query("last_event_id");
  if (!raw) return undefined;

  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function createSseResponse(stream: ReadableStream<Uint8Array>): Response {
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
    },
  });
}
