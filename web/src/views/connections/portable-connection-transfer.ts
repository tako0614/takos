import { createSignal } from "solid-js";
import type { useMcpServers } from "../../hooks/useMcpServers.ts";
import type { useI18n } from "../../store/i18n.ts";
import type { useToast } from "../../store/toast.ts";

type PortableConnectionTransferOptions = Pick<
  ReturnType<typeof useMcpServers>,
  "exportConnections" | "importConnections"
> & {
  getSpaceId: () => string;
  t: ReturnType<typeof useI18n>["t"];
  showToast: ReturnType<typeof useToast>["showToast"];
};

export function createPortableConnectionTransfer({
  exportConnections,
  importConnections,
  getSpaceId,
  t,
  showToast,
}: PortableConnectionTransferOptions) {
  const [authorizationLinks, setAuthorizationLinks] = createSignal<
    Array<{ name: string; url: string }>
  >([]);
  const [busy, setBusy] = createSignal(false);
  let importInput: HTMLInputElement | undefined;

  const handleExport = async () => {
    setBusy(true);
    try {
      const exportDocument = await exportConnections();
      const blob = new Blob([JSON.stringify(exportDocument, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const anchor = globalThis.document.createElement("a");
      anchor.href = url;
      anchor.download = `takos-connections-${getSpaceId()}.json`;
      anchor.click();
      URL.revokeObjectURL(url);
      showToast("success", t("connectionsExported"));
    } catch (cause) {
      showToast(
        "error",
        cause instanceof Error ? cause.message : t("connectionsExportFailed"),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleImportFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 1024 * 1024) {
      showToast("error", t("connectionsImportTooLarge"));
      return;
    }
    setBusy(true);
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      const result = await importConnections(parsed);
      setAuthorizationLinks(
        result.connections.flatMap((connection) =>
          connection.authorization_url
            ? [{ name: connection.name, url: connection.authorization_url }]
            : [],
        ),
      );
      const failed =
        result.connections.filter((entry) => entry.status === "failed").length +
        result.registry_sources.filter((entry) => entry.status === "failed")
          .length;
      showToast(
        failed > 0 ? "error" : "success",
        failed > 0
          ? t("connectionsImportedWithFailures", { count: failed })
          : t("connectionsImported"),
      );
    } catch (cause) {
      showToast(
        "error",
        cause instanceof Error ? cause.message : t("connectionsImportFailed"),
      );
    } finally {
      setBusy(false);
      if (importInput) importInput.value = "";
    }
  };

  return {
    busy,
    authorizationLinks,
    exportFile: handleExport,
    importFile: handleImportFile,
    chooseImportFile() {
      importInput?.click();
    },
    setImportInput(input: HTMLInputElement) {
      importInput = input;
    },
  };
}
