import { expect, mock, test } from "bun:test";
import { createPortableConnectionTransfer } from "../../../views/connections/portable-connection-transfer.ts";

type TransferOptions = Parameters<typeof createPortableConnectionTransfer>[0];
type ImportResult = Awaited<ReturnType<TransferOptions["importConnections"]>>;

function setup(importConnections: TransferOptions["importConnections"]) {
  const toast = mock((_kind: Parameters<TransferOptions["showToast"]>[0], _message: string) => "toast-id");
  const transfer = createPortableConnectionTransfer({
    exportConnections: async () => {
      throw new Error("Unexpected export");
    },
    importConnections,
    getSpaceId: () => "fixture-space",
    t: (key, params) => key === "connectionsImportedWithFailures"
      ? `${key}:${params?.count}`
      : key,
    showToast: toast,
  });
  const input = { value: "connections.json", click: mock(() => {}) };
  transfer.setImportInput(input as unknown as HTMLInputElement);
  return { transfer, input, toast };
}

test("publishes authorization links and reports both kinds of partial import failure", async () => {
  let settle!: (result: ImportResult) => void;
  const heldResult = new Promise<ImportResult>((resolve) => { settle = resolve; });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const importConnections = mock((_document: unknown) => {
    markStarted();
    return heldResult;
  });
  const { transfer, input, toast } = setup(importConnections);
  transfer.chooseImportFile();
  expect(input.click).toHaveBeenCalledTimes(1);

  const portable = { format: 1, connections: [{ name: "fixture" }] };
  const pending = transfer.importFile(new File([JSON.stringify(portable)], "connections.json"));
  await started;
  expect(importConnections.mock.calls).toEqual([[portable]]);
  expect(transfer.busy()).toBe(true);
  expect(transfer.authorizationLinks()).toEqual([]);
  expect(input.value).toBe("connections.json");

  settle({
    connections: [
      {
        name: "Login",
        status: "created",
        authorization_url: "https://example.invalid/authorize",
        tool_policies_require_review: 1,
      },
      { name: "Skipped", status: "failed", tool_policies_require_review: 0 },
    ],
    registry_sources: [{ status: "failed" }, { status: "created" }],
  });
  await pending;

  expect(transfer.authorizationLinks()).toEqual([
    { name: "Login", url: "https://example.invalid/authorize" },
  ]);
  expect(toast.mock.calls).toEqual([["error", "connectionsImportedWithFailures:2"]]);
  expect(transfer.busy()).toBe(false);
  expect(input.value).toBe("");
});

test("accepts exactly one MiB and rejects missing or oversized files before import", async () => {
  const importConnections = mock(async (_document: unknown) => ({
    connections: [],
    registry_sources: [],
  }));
  const { transfer, input, toast } = setup(importConnections);
  const oneMiB = 1024 * 1024;
  const atLimit = "{}" + " ".repeat(oneMiB - 2);

  await transfer.importFile(undefined);
  expect(toast).not.toHaveBeenCalled();
  await transfer.importFile(new File([atLimit + " "], "over-limit.json"));
  expect(importConnections).not.toHaveBeenCalled();
  expect(input.value).toBe("connections.json");
  expect(transfer.busy()).toBe(false);

  await transfer.importFile(new File([atLimit], "at-limit.json"));
  expect(importConnections.mock.calls).toEqual([[{}]]);
  expect(toast.mock.calls).toEqual([
    ["error", "connectionsImportTooLarge"],
    ["success", "connectionsImported"],
  ]);
  expect(input.value).toBe("");
});

test("retains outstanding authorization links and re-arms the input after failed imports", async () => {
  const importConnections = mock(async (_document: unknown): Promise<ImportResult> => ({
    connections: [
      {
        name: "Login",
        status: "created",
        authorization_url: "https://example.invalid/authorize",
        tool_policies_require_review: 0,
      },
    ],
    registry_sources: [],
  }));
  const { transfer, input, toast } = setup(importConnections);
  const valid = new File(["{}"], "connections.json");
  await transfer.importFile(valid);
  const priorLinks = transfer.authorizationLinks();

  input.value = valid.name;
  await transfer.importFile(new File(["{"], valid.name));
  expect(importConnections).toHaveBeenCalledTimes(1);
  expect(transfer.authorizationLinks()).toBe(priorLinks);
  expect(transfer.busy()).toBe(false);
  expect(input.value).toBe("");

  input.value = valid.name;
  importConnections.mockRejectedValueOnce(new Error("Fixture import refused"));
  await transfer.importFile(valid);
  expect(importConnections).toHaveBeenCalledTimes(2);
  expect(transfer.authorizationLinks()).toBe(priorLinks);
  expect(transfer.busy()).toBe(false);
  expect(input.value).toBe("");
  expect(toast.mock.calls).toEqual([
    ["success", "connectionsImported"],
    ["error", expect.any(String)],
    ["error", "Fixture import refused"],
  ]);
});
