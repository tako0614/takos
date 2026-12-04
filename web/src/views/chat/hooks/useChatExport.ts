import { type Accessor, createSignal } from "solid-js";
import { getErrorMessage } from "../../../lib/errors.ts";
import { rpc } from "../../../lib/rpc.ts";
import { useI18n } from "../../../store/i18n.ts";
import { useToast } from "../../../store/toast.ts";

function parseContentDispositionFilename(value: string | null): string | null {
  if (!value) return null;
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(value);
  if (utf8?.[1]) {
    try {
      return decodeURIComponent(utf8[1]);
    } catch {
      return utf8[1];
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(value);
  return plain?.[1] || null;
}

export function useChatExport(threadId: Accessor<string>) {
  const { t } = useI18n();
  const { showToast } = useToast();
  const [showExportModal, setShowExportModal] = createSignal(false);

  const downloadExport = async (format: "markdown" | "json" | "pdf") => {
    try {
      const currentThreadId = threadId();
      const res = await rpc.threads[":id"].export.$get({
        param: { id: currentThreadId },
        query: { format },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: unknown };
        throw new Error(getErrorMessage(body.error, t("exportFailed")));
      }
      const filename = parseContentDispositionFilename(
        res.headers.get("Content-Disposition"),
      ) ||
        `thread-${currentThreadId}.${format === "markdown" ? "md" : format}`;
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
      } finally {
        URL.revokeObjectURL(url);
      }
      showToast("success", t("download"));
    } catch (err) {
      showToast(
        "error",
        err instanceof Error ? err.message : t("exportFailed"),
      );
    }
  };

  return { showExportModal, setShowExportModal, downloadExport };
}
