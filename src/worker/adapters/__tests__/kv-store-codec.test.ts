import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
} from "@aws-sdk/client-dynamodb";
import { createDynamoKvStore } from "../dynamo-kv-store.ts";
import { coerceValue, serializeValue } from "../kv-store-shared.ts";

const originalSend = DynamoDBClient.prototype.send;
let sentCommands: unknown[] = [];

beforeEach(() => {
  sentCommands = [];
  DynamoDBClient.prototype.send = (async function (command: unknown) {
    sentCommands.push(command);
    if (command instanceof GetItemCommand) {
      const key = command.input.Key?.pk?.S;
      if (key === "expired") {
        return {
          Item: { pk: { S: key }, value: { S: '{"ok":true}' }, expiration: { N: "1" } },
        };
      }
      if (key === "empty") {
        return {
          Item: {
            pk: { S: key },
            value: { S: "" },
            metadata: { S: JSON.stringify({ source: "fixture" }) },
          },
        };
      }
      return {
        Item: {
          pk: { S: key ?? "fixture" },
          value: { S: '{"ok":true}' },
          metadata: { S: JSON.stringify({ source: "fixture" }) },
        },
      };
    }
    return {};
  }) as typeof DynamoDBClient.prototype.send;
});

test("shared KV codec preserves text, JSON, binary, stream, and empty conversions", async () => {
  expect(coerceValue("hello")).toBe("hello");
  expect(coerceValue('{"ok":true}', "json")).toEqual({ ok: true });
  expect([...new Uint8Array(coerceValue("hello", "arrayBuffer") as ArrayBuffer)])
    .toEqual([...new TextEncoder().encode("hello")]);

  const stream = coerceValue("hello", "stream") as ReadableStream<Uint8Array>;
  expect(new TextDecoder().decode(await new Response(stream).arrayBuffer()))
    .toBe("hello");
  expect(coerceValue("", "text")).toBe("");

  expect(serializeValue("hello")).toBe("hello");
  expect(serializeValue(new TextEncoder().encode("hello").buffer)).toBe(
    "hello",
  );
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("hello"));
      controller.close();
    },
  });
  expect(await serializeValue(input)).toBe("hello");
});

test("Dynamo writes strings before yielding and preserves stored attributes", async () => {
  const kv = createDynamoKvStore({ region: "fixture", tableName: "fixture" });
  const pending = kv.put("fixture", "", {
    expiration: 123,
    expirationTtl: 999,
    metadata: { source: "fixture" },
  });

  expect(sentCommands).toHaveLength(1);
  const command = sentCommands[0];
  expect(command).toBeInstanceOf(PutItemCommand);
  expect((command as PutItemCommand).input).toEqual({
    TableName: "fixture",
    Item: {
      pk: { S: "fixture" },
      value: { S: "" },
      metadata: { S: JSON.stringify({ source: "fixture" }) },
      expiration: { N: "123" },
    },
  });
  await pending;

  const ttlBefore = Math.floor(Date.now() / 1000);
  await kv.put("ttl", "value", { expirationTtl: 60 });
  const ttlCommand = sentCommands.at(-1) as PutItemCommand;
  const ttlExpiration = Number(ttlCommand.input.Item?.expiration?.N);
  expect(ttlExpiration).toBeGreaterThanOrEqual(ttlBefore + 60);
  expect(ttlExpiration).toBeLessThanOrEqual(
    Math.floor(Date.now() / 1000) + 60,
  );

  expect(await kv.get<string>("fixture", "text")).toBe('{"ok":true}');
  expect(await kv.get<{ ok: boolean }>("fixture", "json")).toEqual({
    ok: true,
  });
  const arrayBuffer = await kv.get<ArrayBuffer>("fixture", "arrayBuffer");
  if (!arrayBuffer) throw new Error("expected DynamoDB array buffer value");
  expect([...new Uint8Array(arrayBuffer)]).toEqual([
    ...new TextEncoder().encode('{"ok":true}'),
  ]);
  const stream = await kv.get<ReadableStream<Uint8Array>>(
    "fixture",
    "stream",
  );
  expect(new TextDecoder().decode(await new Response(stream).arrayBuffer()))
    .toBe('{"ok":true}');
  expect(await kv.get("expired", "json")).toBeNull();
  const withMetadata = await kv.getWithMetadata<{ ok: boolean }>(
    "fixture",
    "json",
  );
  expect(withMetadata).toEqual({
    value: { ok: true },
    metadata: { source: "fixture" },
    cacheStatus: null,
  });
  expect(await kv.get("empty", "text")).toBeNull();
  expect(await kv.getWithMetadata("empty", "text")).toEqual({
    value: null,
    metadata: null,
    cacheStatus: null,
  });
  expect(
    sentCommands.filter((entry) => entry instanceof GetItemCommand),
  ).toHaveLength(8);
});

afterEach(() => {
  DynamoDBClient.prototype.send = originalSend;
});

test("Dynamo stream serialization waits for stream data before sending", async () => {
  const kv = createDynamoKvStore({ region: "fixture", tableName: "fixture" });
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("stream-value"));
      controller.close();
    },
  });

  const pending = kv.put("stream", stream);
  expect(sentCommands).toHaveLength(0);
  await pending;

  const command = sentCommands[0] as PutItemCommand;
  expect(command.input.Item?.value).toEqual({ S: "stream-value" });
});
