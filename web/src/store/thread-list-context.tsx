import {
  createContext,
  createMemo,
  createResource,
  type ParentComponent,
  useContext,
} from "solid-js";
import { useAuth } from "../hooks/useAuth.tsx";
import { exactRpc, rpcJson } from "../lib/rpc.ts";
import { getSpaceIdentifier } from "../lib/spaces.ts";
import type { Space, Thread } from "../types/index.ts";
import { useConfirmDialog } from "./confirm-dialog.ts";
import { useI18n } from "./i18n.ts";
import { useToast } from "./toast.ts";

type ThreadsBySpace = Record<string, Thread[]>;

interface ThreadListContextValue {
  readonly threadsBySpace: ThreadsBySpace;
  readonly allThreads: Thread[];
  recordCreated: (spaceId: string, thread: Thread) => void;
  recordTitle: (threadId: string, title: string) => void;
  spaceForThread: (threadId: string) => string | undefined;
  deleteThread: (threadId: string, onDeleted: () => void) => Promise<void>;
  toggleArchiveThread: (thread: Thread) => Promise<void>;
}

const ThreadListContext = createContext<ThreadListContextValue>();

async function fetchThreadsBySpace(
  spaces: Space[],
): Promise<Record<string, Thread[]>> {
  if (spaces.length === 0) {
    return {};
  }

  const entries = await Promise.all(
    spaces.map(async (space) => {
      const identifier = getSpaceIdentifier(space);
      try {
        const response = await exactRpc.spaces[":spaceId"].threads.$get({
          param: { spaceId: identifier },
          query: { status: "active" },
        });
        const data = await rpcJson(response);
        return [identifier, data.threads] as const;
      } catch {
        return [identifier, [] as Thread[]] as const;
      }
    }),
  );

  return Object.fromEntries(entries);
}

export const ThreadListProvider: ParentComponent = (props) => {
  const auth = useAuth();
  const { t } = useI18n();
  const toast = useToast();
  const { confirm } = useConfirmDialog();

  const threadSource = createMemo(() =>
    auth.authState === "authenticated"
      ? auth.spaces.map((space) => getSpaceIdentifier(space)).join("|")
      : ""
  );
  const [threadsBySpaceSignal, threadControls] = createResource(
    threadSource,
    async (key) => {
      if (!key) {
        return {};
      }
      return await fetchThreadsBySpace(auth.spaces);
    },
    { initialValue: {} as Record<string, Thread[]> },
  );

  const allThreads = createMemo(() =>
    Object.values(threadsBySpaceSignal() ?? {}).flat()
  );

  const updateThreads = (update: (current: ThreadsBySpace) => ThreadsBySpace) => {
    const next = update(threadsBySpaceSignal() ?? {});
    threadControls.mutate(() => next);
  };

  const fetchAllThreads = async () => {
    const next = await fetchThreadsBySpace(auth.spaces);
    threadControls.mutate(() => next);
  };

  const recordCreated = (spaceId: string, thread: Thread) => {
    updateThreads((previous) => ({
      ...previous,
      [spaceId]: [thread, ...(previous[spaceId] ?? [])],
    }));
  };

  const recordTitle = (threadId: string, title: string) => {
    updateThreads((previous) => {
      const next: ThreadsBySpace = {};
      for (const key of Object.keys(previous)) {
        next[key] = previous[key].map((thread) =>
          thread.id === threadId ? { ...thread, title } : thread
        );
      }
      return next;
    });
  };

  const spaceForThread = (threadId: string) => {
    const threadMap = threadsBySpaceSignal() ?? {};
    for (const [spaceId, threads] of Object.entries(threadMap)) {
      if (threads.some((candidate) => candidate.id === threadId)) {
        return spaceId;
      }
    }
    return undefined;
  };

  const deleteThread = async (
    threadId: string,
    onDeleted: () => void,
  ) => {
    const confirmed = await confirm({
      title: t("confirmDelete"),
      message: t("confirmDeleteThread"),
      confirmText: t("delete"),
      danger: true,
    });
    if (!confirmed) return;

    try {
      const response = await exactRpc.threads[":id"].$delete({
        param: { id: threadId },
      });
      await rpcJson(response);
      updateThreads((previous) => {
        const next: Record<string, Thread[]> = {};
        for (const key of Object.keys(previous)) {
          next[key] = previous[key].filter((thread) => thread.id !== threadId);
        }
        return next;
      });
      onDeleted();
      toast.showToast("success", t("deleted"));
    } catch {
      toast.showToast("error", t("failedToDelete"));
    }
  };

  const toggleArchiveThread = async (thread: Thread) => {
    try {
      const archive = thread.status !== "archived";
      const response = await (archive
        ? exactRpc.threads[":id"].archive.$post({ param: { id: thread.id } })
        : exactRpc.threads[":id"].unarchive.$post({ param: { id: thread.id } }));
      await rpcJson(response);
      await fetchAllThreads();
      toast.showToast(
        "success",
        archive ? t("archiveThread") : t("unarchiveThread"),
      );
    } catch (error) {
      toast.showToast(
        "error",
        error instanceof Error ? error.message : t("failedToSave"),
      );
    }
  };

  const value: ThreadListContextValue = {
    get threadsBySpace() {
      return threadsBySpaceSignal() ?? {};
    },
    get allThreads() {
      return allThreads();
    },
    recordCreated,
    recordTitle,
    spaceForThread,
    deleteThread,
    toggleArchiveThread,
  };

  return (
    <ThreadListContext.Provider value={value}>
      {props.children}
    </ThreadListContext.Provider>
  );
};

export function useThreadList(): ThreadListContextValue {
  const context = useContext(ThreadListContext);
  if (!context) {
    throw new Error("useThreadList must be used within a ThreadListProvider");
  }
  return context;
}
