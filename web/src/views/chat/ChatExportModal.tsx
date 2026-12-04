import { useI18n } from "../../store/i18n.ts";
import { Modal } from "../../components/ui/Modal.tsx";
import { Button } from "../../components/ui/Button.tsx";
import { Icons } from "../../lib/Icons.tsx";
import { rpc } from "../../lib/rpc.ts";
import { getErrorMessage } from "../../lib/errors.ts";
import { useToast } from "../../store/toast.ts";

export interface ChatExportModalProps {
  isOpen: boolean;
  onClose: () => void;
  threadId: string;
}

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

export function ChatExportModal(props: ChatExportModalProps) {
  const { t } = useI18n();
  const { showToast } = useToast();

  const downloadExport = async (format: "markdown" | "json" | "pdf") => {
    try {
      const currentThreadId = props.threadId;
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

  return (
    <Modal
      isOpen={props.isOpen}
      onClose={props.onClose}
      title={t("download")}
      size="md"
    >
      <div class="flex flex-col gap-2.5">
        <Button
          variant="secondary"
          class="w-full justify-start"
          autofocus
          onClick={() => downloadExport("markdown")}
          leftIcon={<Icons.Download class="w-4 h-4" aria-hidden="true" />}
        >
          Markdown
        </Button>
        <Button
          variant="secondary"
          class="w-full justify-start"
          onClick={() => downloadExport("json")}
          leftIcon={<Icons.Download class="w-4 h-4" aria-hidden="true" />}
        >
          JSON
        </Button>
        <Button
          variant="secondary"
          class="w-full justify-start"
          onClick={() => downloadExport("pdf")}
          leftIcon={<Icons.Download class="w-4 h-4" aria-hidden="true" />}
        >
          PDF
        </Button>
      </div>
    </Modal>
  );
}
