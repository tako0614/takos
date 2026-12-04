import {
  type Accessor,
  createEffect,
  createSignal,
  on,
  type Setter,
} from "solid-js";
import { rpc, rpcJson } from "../lib/rpc.ts";
import { createLatestRequest } from "../lib/createLatestRequest.ts";
import { useI18n } from "../store/i18n.ts";
import { useToast } from "../store/toast.ts";
import { useConfirmDialog } from "../store/confirm-dialog.ts";
import type { Memory, Reminder } from "../types/index.ts";

export interface MemoryFormState {
  content: string;
  type: Memory["type"];
  category: string;
  saving: boolean;
}

export interface ReminderFormState {
  content: string;
  triggerType: Reminder["trigger_type"];
  triggerValue: string;
  priority: Reminder["priority"];
  saving: boolean;
}

export interface CreateMemoryData {
  content: string;
  type: Memory["type"];
  category?: string;
  source?: string;
}

export interface CreateReminderData {
  content: string;
  trigger_type: Reminder["trigger_type"];
  trigger_value: string;
  priority: Reminder["priority"];
}

export interface UseMemoryDataReturn {
  memories: () => Memory[];
  reminders: () => Reminder[];
  loading: () => boolean;
  error: () => string | null;
  fetchMemories: () => Promise<void>;
  fetchReminders: () => Promise<void>;
  deleteMemory: (id: string) => Promise<void>;
  deleteReminder: (id: string) => Promise<void>;
  createMemory: (data: CreateMemoryData) => Promise<boolean>;
  createReminder: (data: CreateReminderData) => Promise<boolean>;
  savingMemory: () => boolean;
  savingReminder: () => boolean;
  memoryForm: () => MemoryFormState;
  setMemoryForm: Setter<MemoryFormState>;
  reminderForm: () => ReminderFormState;
  setReminderForm: Setter<ReminderFormState>;
  handleCreateMemory: (e: Event) => Promise<boolean>;
  handleCreateReminder: (e: Event) => Promise<boolean>;
  getTypeIcon: (type: Memory["type"]) => string;
  getTypeLabel: (type: Memory["type"]) => string;
  getTriggerIcon: (type: Reminder["trigger_type"]) => string;
}

export function useMemoryData(
  spaceId: Accessor<string | undefined>,
): UseMemoryDataReturn {
  const { t } = useI18n();
  const { showToast } = useToast();
  const { confirm } = useConfirmDialog();
  const currentSpaceId = () => spaceId() ?? "";

  const [memories, setMemories] = createSignal<Memory[]>([]);
  const [reminders, setReminders] = createSignal<Reminder[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string | null>(null);
  const latestMemories = createLatestRequest();
  const latestReminders = createLatestRequest();

  const [memoryForm, setMemoryForm] = createSignal<MemoryFormState>({
    content: "",
    type: "semantic",
    category: "",
    saving: false,
  });

  const [reminderForm, setReminderForm] = createSignal<ReminderFormState>({
    content: "",
    triggerType: "time",
    triggerValue: "",
    priority: "normal",
    saving: false,
  });

  const fetchMemories = async () => {
    const targetSpaceId = currentSpaceId();
    if (!targetSpaceId) {
      setMemories([]);
      setLoading(false);
      return;
    }
    const claim = latestMemories.claim();
    setLoading(true);
    setError(null);
    try {
      const res = await rpc.spaces[":spaceId"].memories.$get({
        param: { spaceId: targetSpaceId },
        query: {},
      });
      if (!claim.won()) return;
      const data = await rpcJson<{ memories: Memory[] }>(res);
      if (!claim.won()) return;
      setMemories(data.memories || []);
    } catch (err) {
      if (!claim.won()) return;
      setError(err instanceof Error ? err.message : t("failedToFetchMemories"));
      setMemories([]);
    } finally {
      if (claim.won()) {
        setLoading(false);
      }
    }
  };

  const fetchReminders = async () => {
    const targetSpaceId = currentSpaceId();
    if (!targetSpaceId) {
      setReminders([]);
      return;
    }
    const claim = latestReminders.claim();
    try {
      const res = await rpc.spaces[":spaceId"].reminders.$get({
        param: { spaceId: targetSpaceId },
        query: {},
      });
      if (!claim.won()) return;
      const data = await rpcJson<{ reminders: Reminder[] }>(res);
      if (!claim.won()) return;
      setReminders(data.reminders || []);
    } catch (err) {
      if (!claim.won()) return;
      setError(
        err instanceof Error ? err.message : t("failedToFetchReminders"),
      );
      setReminders([]);
    }
  };

  createEffect(on(spaceId, (nextSpaceId) => {
    latestMemories.next();
    latestReminders.next();
    setMemories([]);
    setReminders([]);
    setError(null);
    if (nextSpaceId) {
      void fetchMemories();
      void fetchReminders();
    } else {
      setLoading(false);
    }
  }));

  const deleteMemory = async (id: string) => {
    const confirmed = await confirm({
      title: t("confirmDelete"),
      message: t("confirmDeleteMemory"),
      confirmText: t("delete"),
      danger: true,
    });
    if (!confirmed) return;
    try {
      const res = await rpc.memories[":id"].$delete({ param: { id } });
      await rpcJson(res);
      setMemories((prev) => prev.filter((m) => m.id !== id));
      showToast("success", t("memoryDeleted"));
    } catch {
      showToast("error", t("failedToDelete"));
    }
  };

  const deleteReminder = async (id: string) => {
    const confirmed = await confirm({
      title: t("confirmDelete"),
      message: t("confirmDeleteReminder"),
      confirmText: t("delete"),
      danger: true,
    });
    if (!confirmed) return;
    try {
      const res = await rpc.reminders[":id"].$delete({ param: { id } });
      await rpcJson(res);
      setReminders((prev) => prev.filter((r) => r.id !== id));
      showToast("success", t("deleted"));
    } catch {
      showToast("error", t("failedToDelete"));
    }
  };

  const saveMemory = async (
    prepare: () => {
      targetSpaceId: string;
      body: () => CreateMemoryData;
      resetFormOnSuccess: boolean;
    } | null,
  ): Promise<boolean> => {
    const request = prepare();
    if (!request) return false;
    setMemoryForm((prev) => ({ ...prev, saving: true }));
    try {
      const res = await rpc.spaces[":spaceId"].memories.$post({
        param: { spaceId: request.targetSpaceId },
        json: request.body(),
      });
      const result = await rpcJson<{ memory: Memory }>(res);
      setMemories((prev) => [result.memory, ...prev]);
      if (request.resetFormOnSuccess) {
        setMemoryForm((prev) => ({ ...prev, content: "", category: "" }));
      }
      showToast("success", t("memoryCreated"));
      return true;
    } catch {
      showToast("error", t("failedToCreate"));
      return false;
    } finally {
      setMemoryForm((prev) => ({ ...prev, saving: false }));
    }
  };

  const createMemory = (data: CreateMemoryData): Promise<boolean> =>
    saveMemory(() => {
      const targetSpaceId = currentSpaceId();
      if (!targetSpaceId) return null;
      return {
        targetSpaceId,
        body: () => ({
          content: data.content.trim(),
          type: data.type,
          category: data.category?.trim() || undefined,
          source: data.source,
        }),
        resetFormOnSuccess: false,
      };
    });

  const createReminder = async (data: CreateReminderData): Promise<boolean> => {
    const targetSpaceId = currentSpaceId();
    if (!targetSpaceId) return false;
    setReminderForm((prev) => ({ ...prev, saving: true }));
    try {
      const res = await rpc.spaces[":spaceId"].reminders.$post({
        param: { spaceId: targetSpaceId },
        json: {
          content: data.content.trim(),
          trigger_type: data.trigger_type,
          trigger_value: data.trigger_value.trim(),
          priority: data.priority,
        },
      });
      const result = await rpcJson<{ reminder: Reminder }>(res);
      setReminders((prev) => [result.reminder, ...prev]);
      showToast("success", t("reminderCreated"));
      return true;
    } catch {
      showToast("error", t("failedToCreate"));
      return false;
    } finally {
      setReminderForm((prev) => ({ ...prev, saving: false }));
    }
  };

  const handleCreateMemory = (e: Event): Promise<boolean> =>
    saveMemory(() => {
      e.preventDefault();
      const form = memoryForm();
      const targetSpaceId = currentSpaceId();
      if (!form.content.trim() || !targetSpaceId) return null;
      return {
        targetSpaceId,
        body: () => ({
          content: form.content.trim(),
          type: form.type,
          category: form.category.trim() || undefined,
        }),
        resetFormOnSuccess: true,
      };
    });

  const handleCreateReminder = async (e: Event): Promise<boolean> => {
    e.preventDefault();
    const form = reminderForm();
    const targetSpaceId = currentSpaceId();
    if (!form.content.trim() || !form.triggerValue.trim() || !targetSpaceId) {
      return false;
    }
    setReminderForm((prev) => ({ ...prev, saving: true }));
    try {
      const res = await rpc.spaces[":spaceId"].reminders.$post({
        param: { spaceId: targetSpaceId },
        json: {
          content: form.content.trim(),
          trigger_type: form.triggerType,
          trigger_value: form.triggerValue.trim(),
          priority: form.priority,
        },
      });
      const data = await rpcJson<{ reminder: Reminder }>(res);
      setReminders((prev) => [data.reminder, ...prev]);
      setReminderForm((prev) => ({ ...prev, content: "", triggerValue: "" }));
      showToast("success", t("reminderCreated"));
      return true;
    } catch {
      showToast("error", t("failedToCreate"));
      return false;
    } finally {
      setReminderForm((prev) => ({ ...prev, saving: false }));
    }
  };

  const getTypeIcon = (type: Memory["type"]) => {
    switch (type) {
      case "episode":
        return "\u{1F4C5}";
      case "semantic":
        return "\u{1F4A1}";
      case "procedural":
        return "\u{1F4CB}";
    }
  };

  const getTypeLabel = (type: Memory["type"]) => {
    switch (type) {
      case "episode":
        return t("memoryEpisode");
      case "semantic":
        return t("memorySemantic");
      case "procedural":
        return t("memoryProcedural");
    }
  };

  const getTriggerIcon = (type: Reminder["trigger_type"]) => {
    switch (type) {
      case "time":
        return "\u23F0";
      case "condition":
        return "\u{1F3AF}";
      case "context":
        return "\u{1F4AC}";
    }
  };

  return {
    memories,
    reminders,
    loading,
    error,
    fetchMemories,
    fetchReminders,
    deleteMemory,
    deleteReminder,
    createMemory,
    createReminder,
    savingMemory: () => memoryForm().saving,
    savingReminder: () => reminderForm().saving,
    memoryForm,
    setMemoryForm,
    reminderForm,
    setReminderForm,
    handleCreateMemory,
    handleCreateReminder,
    getTypeIcon,
    getTypeLabel,
    getTriggerIcon,
  };
}
