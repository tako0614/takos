import { createSignal } from "solid-js";
import type { TranslationKey } from "../../../i18n.ts";
import { exactRpc, rpc, rpcJson, rpcPath } from "../../../lib/rpc.ts";
import type { Language } from "../../../lib/locale.ts";
import type { AgentTask, RouteState, Run } from "../../../types/index.ts";

interface TaskRunStarterOptions {
  getSpaceId: () => string;
  getLocale: () => Language;
  showToast: (type: "success" | "error", message: string) => void;
  t: (key: TranslationKey) => string;
  refreshTasks: () => Promise<void>;
  navigate: (route: Partial<RouteState>) => void;
}

export function createTaskRunStarter({
  getSpaceId,
  getLocale,
  showToast,
  t,
  refreshTasks,
  navigate,
}: TaskRunStarterOptions) {
  const [startingTaskId, setStartingTaskId] = createSignal<string | null>(null);

  const startTask = async (task: AgentTask) => {
    if (startingTaskId() === task.id) return;
    setStartingTaskId(task.id);
    try {
      let threadId = task.thread_id;

      if (!threadId) {
        const threadRes = await exactRpc.spaces[":spaceId"].threads.$post({
          param: { spaceId: getSpaceId() },
          json: { title: task.title, locale: getLocale() },
        });
        const threadResponse = await rpcJson(threadRes);
        threadId = threadResponse.thread.id;
        const patchRes = await exactRpc["agent-tasks"][":id"].$patch({
          param: { id: task.id },
          json: { thread_id: threadId },
        });
        await rpcJson(patchRes);
      }

      const msgRes = await rpcPath(rpc, "threads", ":id", "messages").$post({
        param: { id: threadId },
        json: {
          role: "user",
          content: task.description?.trim() || task.title,
        },
      });
      await rpcJson(msgRes);

      const runPayload: {
        agent_type: string;
        model?: string;
        input?: Record<string, unknown>;
      } = {
        agent_type: task.agent_type || "default",
        input: { locale: getLocale() },
      };
      if (task.model) {
        runPayload.model = task.model;
      }

      const runRes = await rpcPath(rpc, "threads", ":threadId", "runs").$post({
        param: { threadId },
        json: runPayload,
      });
      const runResponse = await rpcJson<{ run: Run }>(runRes);

      const finalRes = await exactRpc["agent-tasks"][":id"].$patch({
        param: { id: task.id },
        json: {
          status: "in_progress",
          last_run_id: runResponse.run.id,
          started_at: new Date().toISOString(),
          thread_id: threadId,
        },
      });
      await rpcJson(finalRes);

      showToast("success", t("taskRunStarted"));
      await refreshTasks();
      navigate({
        view: "chat",
        spaceId: getSpaceId(),
        threadId,
        runId: runResponse.run.id,
        messageId: undefined,
      });
    } catch {
      showToast("error", t("taskRunFailed"));
    } finally {
      setStartingTaskId(null);
    }
  };

  return { startTask, startingTaskId };
}
