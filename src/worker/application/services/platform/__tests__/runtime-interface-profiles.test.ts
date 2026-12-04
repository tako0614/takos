import { test } from "bun:test";
import { assertEquals } from "@takos/test/assert";

import {
  getRuntimeInterfaceProtocolAdapter,
  listRuntimeInterfaceProtocolAdapters,
  rankAuthorizedFileHandlers,
  type AuthorizedFileHandler,
} from "../runtime-interface-profiles.ts";

test("runtime Interface registry dispatches mcp.server to the executable MCP adapter", () => {
  assertEquals(getRuntimeInterfaceProtocolAdapter("mcp.server"), {
    type: "mcp.server",
    version: "2025-11-25",
    mode: "executable",
    adapter: "mcp",
  });
});

test("runtime Interface registry marks OpenAPI and S3 protocols discovery-only", () => {
  assertEquals(
    listRuntimeInterfaceProtocolAdapters()
      .filter((adapter) => adapter.mode === "discovery-only")
      .map((adapter) => adapter.type),
    ["http.openapi", "storage.s3"],
  );
});

test("runtime Interface registry keeps unknown protocols metadata-only", () => {
  assertEquals(getRuntimeInterfaceProtocolAdapter("vendor.private.v1"), {
    type: "vendor.private.v1",
    mode: "metadata-only",
    adapter: null,
  });
});

test("FileHandler ranking uses exact matches and declaration order", () => {
  const handler = (
    idx: number,
    id: string,
    mimeTypes: string[],
    extensions: string[],
  ): AuthorizedFileHandler => ({
    idx,
    id,
    name: id,
    mimeTypes,
    extensions,
    openUrl: "https://files.example.test/open/:id",
  });
  const handlers = [
    handler(0, "extension", [], [".md"]),
    handler(1, "wildcard", ["text/*"], []),
    handler(2, "mime", ["text/markdown"], []),
    handler(3, "both-first", ["text/markdown"], [".md"]),
    handler(4, "both-second", ["text/markdown"], [".md"]),
  ];

  assertEquals(
    rankAuthorizedFileHandlers(handlers, "text/markdown", ".md").map(
      ({ id }) => id,
    ),
    ["both-first", "both-second", "mime", "extension"],
  );
  assertEquals(rankAuthorizedFileHandlers(handlers, "", undefined), handlers);
  assertEquals(rankAuthorizedFileHandlers(handlers, "text/plain", ".txt"), []);
});
