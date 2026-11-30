import { apiJson, exactRpc, rpc, rpcJson } from "../../lib/rpc.ts";
import { deepStrictEqual as assertEquals, ok as assertOk } from "node:assert/strict";
import { test } from "bun:test";


/**
 * `rpcJson` decodes the current Takos common envelope plus protocol flat
 * errors such as OAuth 2.0 (RFC 6749 §5.2). Arbitrary plain-string error
 * messages are not a current UI contract.
 */

function makeResponse(body: unknown, status: number): {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
} {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  };
}

async function getRejection<T>(fn: () => Promise<T>): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error("Expected promise to reject");
}

test("rpcJson - flattens takos common envelope { error: { code, message } }", async () => {
  const res = makeResponse(
    { error: { code: "NOT_FOUND", message: "Repository not found" } },
    404,
  );
  const err = await getRejection(() => rpcJson(res));
  assertOk(err instanceof Error);
  assertEquals(err.message, "Repository not found");
});

test("rpcJson - falls back to envelope code when message is absent", async () => {
  const res = makeResponse({ error: { code: "INTERNAL_ERROR" } }, 500);
  const err = await getRejection(() => rpcJson(res));
  assertOk(err instanceof Error);
  assertEquals(err.message, "INTERNAL_ERROR");
});

test("rpcJson - reads OAuth error_description (RFC 6749)", async () => {
  // Use 400 (RFC 6749 returns 400 for most invalid_* errors) so we exercise
  // the error-decoding path without also triggering the 401 login redirect.
  const res = makeResponse(
    { error: "invalid_client", error_description: "Client not found" },
    400,
  );
  const err = await getRejection(() => rpcJson(res));
  assertOk(err instanceof Error);
  assertEquals(err.message, "Client not found");
});

test("rpcJson - falls back to OAuth error code when description is absent", async () => {
  const res = makeResponse({ error: "invalid_grant" }, 400);
  const err = await getRejection(() => rpcJson(res));
  assertOk(err instanceof Error);
  assertEquals(err.message, "invalid_grant");
});

test("rpcJson - rejects arbitrary plain-string error messages", async () => {
  const res = makeResponse({ error: "Something went wrong" }, 500);
  const err = await getRejection(() => rpcJson(res));
  assertOk(err instanceof Error);
  assertEquals(err.message, "Request failed");
});

test("rpcJson - returns 'Request failed' when body is empty", async () => {
  const res = makeResponse({}, 500);
  const err = await getRejection(() => rpcJson(res));
  assertOk(err instanceof Error);
  assertEquals(err.message, "Request failed");
});

test("rpcJson - returns parsed JSON on 2xx", async () => {
  const res = makeResponse({ hello: "world" }, 200);
  const data = await rpcJson<{ hello: string }>(res);
  assertEquals(data.hello, "world");
});

test("exactRpc is the existing runtime RPC proxy", () => {
  assertEquals(exactRpc, rpc);
  assertEquals(exactRpc.setup.complete.$path(), "/setup/complete");
  assertEquals(
    exactRpc.spaces[":spaceId"].model.$path({
      param: { spaceId: "space-id" },
    }),
    "/spaces/space-id/model",
  );
  assertEquals(exactRpc.spaces.$path(), "/spaces");
  assertEquals(
    exactRpc.spaces[":spaceId"].$path({ param: { spaceId: "space-id" } }),
    "/spaces/space-id",
  );
  assertEquals(
    exactRpc.threads[":id"].shares[":shareId"].revoke.$path({
      param: { id: "thread-id", shareId: "share-id" },
    }),
    "/threads/thread-id/shares/share-id/revoke",
  );
});

test("exact thread share calls preserve list, create, and revoke requests", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ path: string; method: string; body: string | null }> = [];
  try {
    globalThis.fetch = ((input, init) => {
      requests.push({
        path: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : null,
      });
      return Promise.resolve(
        new Response(JSON.stringify({ success: true }), {
          status: init?.method === "POST" && requests.length === 2 ? 201 : 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }) as typeof fetch;

    await exactRpc.threads[":id"].shares.$get({
      param: { id: "thread-id" },
    });
    await exactRpc.threads[":id"].share.$post({
      param: { id: "thread-id" },
      json: { mode: "password", password: "fixture-password", expires_in_days: 7 },
    });
    await exactRpc.threads[":id"].shares[":shareId"].revoke.$post({
      param: { id: "thread-id", shareId: "share-id" },
    });
    assertEquals(requests, [
      { path: "/api/threads/thread-id/shares", method: "GET", body: null },
      {
        path: "/api/threads/thread-id/share",
        method: "POST",
        body: '{"mode":"password","password":"fixture-password","expires_in_days":7}',
      },
      {
        path: "/api/threads/thread-id/shares/share-id/revoke",
        method: "POST",
        body: null,
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("exact thread history calls preserve GET path, query, and empty body", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ path: string; method: string; body: BodyInit | null | undefined }> = [];
  try {
    globalThis.fetch = ((input, init) => {
      requests.push({
        path: String(input),
        method: init?.method ?? "GET",
        body: init?.body,
      });
      return Promise.resolve(new Response(JSON.stringify({ messages: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }));
    }) as typeof fetch;
    await exactRpc.threads[":id"].history.$get({
      param: { id: "thread-id" },
      query: { limit: "100", offset: "0" },
    });
    await exactRpc.threads[":id"].history.$get({
      param: { id: "thread-id" },
      query: { limit: "100", offset: "0", include_messages: "0", root_run_id: "run-id" },
    });
    assertEquals(requests, [
      { path: "/api/threads/thread-id/history?limit=100&offset=0", method: "GET", body: undefined },
      {
        path: "/api/threads/thread-id/history?limit=100&offset=0&include_messages=0&root_run_id=run-id",
        method: "GET",
        body: undefined,
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("exact space CRUD calls keep the existing POST, PATCH, and DELETE requests", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ path: string; method: string; body: string | null }> = [];
  try {
    globalThis.fetch = ((input, init) => {
      requests.push({
        path: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : null,
      });
      return Promise.resolve(
        new Response(
          JSON.stringify(
            init?.method === "DELETE"
              ? { success: true }
              : { space: { slug: "workspace" } },
          ),
          {
            status: init?.method === "POST" ? 201 : 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );
    }) as typeof fetch;

    const created = await exactRpc.spaces.$post({
      json: { name: "Workspace", installFeaturedApps: false },
    });
    assertEquals(created.status, 201);
    assertEquals((await rpcJson(created)).space.slug, "workspace");
    await exactRpc.spaces[":spaceId"].$patch({
      param: { spaceId: "space-id" },
      json: { name: "Updated", description: null },
    });
    await exactRpc.spaces[":spaceId"].$delete({
      param: { spaceId: "space-id" },
    });
    assertEquals(requests, [
      {
        path: "/api/spaces",
        method: "POST",
        body: '{"name":"Workspace","installFeaturedApps":false}',
      },
      {
        path: "/api/spaces/space-id",
        method: "PATCH",
        body: '{"name":"Updated","description":null}',
      },
      { path: "/api/spaces/space-id", method: "DELETE", body: null },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("exact storage management calls preserve paths, methods, and JSON bodies", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ path: string; method: string; body: string | null }> = [];
  try {
    globalThis.fetch = ((input, init) => {
      requests.push({
        path: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : null,
      });
      return Promise.resolve(new Response(JSON.stringify({ success: true }), {
        status: requests.length === 2 ? 201 : 200,
        headers: { "Content-Type": "application/json" },
      }));
    }) as typeof fetch;

    const storage = exactRpc.spaces[":spaceId"].storage;
    await storage.$get({ param: { spaceId: "space-a" }, query: { path: "/docs" } });
    const folder = await storage.folders.$post({
      param: { spaceId: "space-a" },
      json: { name: "notes", parent_path: "/docs" },
    });
    assertEquals(folder.status, 201);
    await storage[":fileId"].$delete({ param: { spaceId: "space-a", fileId: "file-a" } });
    await storage[":fileId"].$patch({
      param: { spaceId: "space-a", fileId: "file-a" },
      json: { name: "renamed" },
    });
    await storage["bulk-delete"].$post({
      param: { spaceId: "space-a" },
      json: { file_ids: ["file-a"] },
    });
    await storage["bulk-move"].$post({
      param: { spaceId: "space-a" },
      json: { file_ids: ["file-a"], parent_path: "/archive" },
    });
    await storage["bulk-rename"].$post({
      param: { spaceId: "space-a" },
      json: { renames: [{ file_id: "file-a", name: "again" }] },
    });
    assertEquals(requests, [
      { path: "/api/spaces/space-a/storage?path=%2Fdocs", method: "GET", body: null },
      { path: "/api/spaces/space-a/storage/folders", method: "POST", body: '{"name":"notes","parent_path":"/docs"}' },
      { path: "/api/spaces/space-a/storage/file-a", method: "DELETE", body: null },
      { path: "/api/spaces/space-a/storage/file-a", method: "PATCH", body: '{"name":"renamed"}' },
      { path: "/api/spaces/space-a/storage/bulk-delete", method: "POST", body: '{"file_ids":["file-a"]}' },
      { path: "/api/spaces/space-a/storage/bulk-move", method: "POST", body: '{"file_ids":["file-a"],"parent_path":"/archive"}' },
      { path: "/api/spaces/space-a/storage/bulk-rename", method: "POST", body: '{"renames":[{"file_id":"file-a","name":"again"}]}' },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("exact storage transfer metadata calls preserve URL, method, body, headers, and success status", async () => {
  const originalFetch = globalThis.fetch;
  const file = {
    id: "file-a",
    space_id: "space-a",
    parent_id: null,
    name: "notes.txt",
    path: "/docs/notes.txt",
    type: "file",
    size: 5,
    mime_type: "text/plain",
    sha256: null,
    uploaded_by: "user-a",
    created_at: "2026-11-29T00:00:00.000Z",
    updated_at: "2026-11-29T00:00:00.000Z",
  };
  const requests: Array<{
    path: string;
    method: string;
    body: string | null;
    contentType: string | null;
  }> = [];
  try {
    globalThis.fetch = ((input, init) => {
      const path = String(input);
      requests.push({
        path,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : null,
        contentType: new Headers(init?.headers).get("content-type"),
      });
      const payload = path.endsWith("/upload-url")
        ? { file_id: "file-a", upload_url: "/upload-a", r2_key: "key-a", expires_at: "tomorrow" }
        : path.endsWith("/confirm-upload")
        ? { file }
        : { download_url: "/download-a", expires_at: "tomorrow", file };
      return Promise.resolve(new Response(JSON.stringify(payload), {
        status: path.endsWith("/upload-url") ? 201 : 200,
        headers: { "Content-Type": "application/json" },
      }));
    }) as typeof fetch;

    const storage = exactRpc.spaces[":spaceId"].storage;
    const chatUpload = await storage["upload-url"].$post({
      param: { spaceId: "space-a" },
      json: { name: "chat.txt", parent_path: "/chat-attachments/thread-a", size: 4, mime_type: "text/plain" },
    });
    assertEquals(chatUpload.status, 201);
    assertEquals((await rpcJson(chatUpload)).file_id, "file-a");
    const spaceUpload = await storage["upload-url"].$post({
      param: { spaceId: "space-a" },
      json: { name: "notes.txt", parent_path: "/docs", size: 5, mime_type: "text/plain" },
    });
    assertEquals(spaceUpload.status, 201);
    const chatConfirmed = await storage["confirm-upload"].$post({
      param: { spaceId: "space-a" },
      json: { file_id: "file-a" },
    });
    assertEquals(chatConfirmed.status, 200);
    assertEquals((await rpcJson(chatConfirmed)).file.name, "notes.txt");
    const spaceConfirmed = await storage["confirm-upload"].$post({
      param: { spaceId: "space-a" },
      json: { file_id: "file-a" },
    });
    assertEquals(spaceConfirmed.status, 200);
    const downloaded = await storage["download-url"].$get({
      param: { spaceId: "space-a" },
      query: { file_id: "file-a" },
    });
    assertEquals(downloaded.status, 200);
    assertEquals((await rpcJson(downloaded)).download_url, "/download-a");
    assertEquals(requests, [
      { path: "/api/spaces/space-a/storage/upload-url", method: "POST", body: '{"name":"chat.txt","parent_path":"/chat-attachments/thread-a","size":4,"mime_type":"text/plain"}', contentType: "application/json" },
      { path: "/api/spaces/space-a/storage/upload-url", method: "POST", body: '{"name":"notes.txt","parent_path":"/docs","size":5,"mime_type":"text/plain"}', contentType: "application/json" },
      { path: "/api/spaces/space-a/storage/confirm-upload", method: "POST", body: '{"file_id":"file-a"}', contentType: "application/json" },
      { path: "/api/spaces/space-a/storage/confirm-upload", method: "POST", body: '{"file_id":"file-a"}', contentType: "application/json" },
      { path: "/api/spaces/space-a/storage/download-url?file_id=file-a", method: "GET", body: null, contentType: null },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("exact agent task CRUD keeps the existing HTTP requests and JSON reads", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{
    path: string;
    method: string;
    body: string | null;
    contentType: string | null;
  }> = [];
  try {
    globalThis.fetch = ((input, init) => {
      const method = init?.method ?? "GET";
      requests.push({
        path: String(input),
        method,
        body: typeof init?.body === "string" ? init.body : null,
        contentType: new Headers(init?.headers).get("content-type"),
      });
      const payload = method === "GET"
        ? { tasks: [] }
        : method === "DELETE"
        ? { success: true }
        : { task: { id: "task-a" } };
      return Promise.resolve(new Response(JSON.stringify(payload), {
        status: method === "POST" ? 201 : 200,
        headers: { "Content-Type": "application/json" },
      }));
    }) as typeof fetch;

    const listed = await exactRpc.spaces[":spaceId"]["agent-tasks"].$get({
      param: { spaceId: "space-a" },
    });
    assertEquals((await rpcJson(listed)).tasks, []);
    const created = await exactRpc.spaces[":spaceId"]["agent-tasks"].$post({
      param: { spaceId: "space-a" },
      json: { title: "Draft", priority: "high" },
    });
    assertEquals(created.status, 201);
    assertEquals((await rpcJson(created)).task.id, "task-a");
    const updated = await exactRpc["agent-tasks"][":id"].$patch({
      param: { id: "task-a" },
      json: { status: "in_progress", thread_id: "thread-a" },
    });
    assertEquals((await rpcJson(updated)).task.id, "task-a");
    const deleted = await exactRpc["agent-tasks"][":id"].$delete({
      param: { id: "task-a" },
    });
    assertEquals((await rpcJson(deleted)).success, true);
    assertEquals(requests, [
      { path: "/api/spaces/space-a/agent-tasks", method: "GET", body: null, contentType: null },
      { path: "/api/spaces/space-a/agent-tasks", method: "POST", body: '{"title":"Draft","priority":"high"}', contentType: "application/json" },
      { path: "/api/agent-tasks/task-a", method: "PATCH", body: '{"status":"in_progress","thread_id":"thread-a"}', contentType: "application/json" },
      { path: "/api/agent-tasks/task-a", method: "DELETE", body: null, contentType: null },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("exact space model calls keep the existing GET and PATCH requests", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ path: string; method: string; body: string | null }> = [];
  try {
    globalThis.fetch = ((input, init) => {
      requests.push({
        path: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : null,
      });
      return Promise.resolve(
        new Response(JSON.stringify({ model: "gpt-5.5" }), {
          headers: { "Content-Type": "application/json" },
        }),
      );
    }) as typeof fetch;

    await exactRpc.spaces[":spaceId"].model.$get({
      param: { spaceId: "space-id" },
    });
    await exactRpc.spaces[":spaceId"].model.$patch({
      param: { spaceId: "space-id" },
      json: { model: "gpt-5.5" },
    });
    assertEquals(requests, [
      { path: "/api/spaces/space-id/model", method: "GET", body: null },
      {
        path: "/api/spaces/space-id/model",
        method: "PATCH",
        body: '{"model":"gpt-5.5"}',
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("apiJson - fetches JSON with an Accept header", async () => {
  const originalFetch = globalThis.fetch;
  let requestedPath = "";
  let acceptHeader = "";
  try {
    globalThis.fetch = ((input, init) => {
      requestedPath = String(input);
      acceptHeader = new Headers(init?.headers).get("Accept") ?? "";
      return Promise.resolve(
        new Response(JSON.stringify({ hello: "world" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }) as typeof fetch;

    const data = await apiJson<{ hello: string }>("/api/example");
    assertEquals(requestedPath, "/api/example");
    assertEquals(acceptHeader, "application/json");
    assertEquals(data.hello, "world");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("apiJson - times out hung requests", async () => {
  const originalFetch = globalThis.fetch;
  let aborted = false;
  try {
    globalThis.fetch = ((_input, init) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise<Response>(() => {});
    }) as typeof fetch;

    const err = await getRejection(() => apiJson("/api/hangs", { timeoutMs: 10 }));
    assertOk(err instanceof Error);
    assertEquals(err.message, "Request timed out");
    assertEquals(aborted, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
