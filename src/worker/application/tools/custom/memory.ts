import type { ToolHandler } from "../tool-definitions.ts";
import { bindToolFamily } from "./define-tools.ts";
import type {
  MemoryType,
  ReminderPriority,
  ReminderTriggerType,
} from "../../../shared/types/index.ts";
import {
  bumpMemoryAccess,
  createMemory,
  createReminder,
  searchMemories,
} from "../../services/memory/memories.ts";

export { REMEMBER, RECALL, SET_REMINDER } from "./define-tools.ts";

const MAX_MEMORY_CONTENT_SIZE = 100_000; // 100KB max per memory entry
const MAX_MEMORY_CATEGORY_SIZE = 1000; // 1000 chars max for category

export const rememberHandler: ToolHandler = async (args, context) => {
  const content = args.content as string;
  const type = args.type as MemoryType;
  const importance = (args.importance as number) || 0.5;
  const category = args.category as string | undefined;

  if (content.length > MAX_MEMORY_CONTENT_SIZE) {
    throw new Error(
      `Memory content too large: ${content.length} chars (max: ${MAX_MEMORY_CONTENT_SIZE})`,
    );
  }

  if (category && category.length > MAX_MEMORY_CATEGORY_SIZE) {
    throw new Error(
      `Memory category too long: ${category.length} chars (max: ${MAX_MEMORY_CATEGORY_SIZE})`,
    );
  }

  await createMemory(context.db, {
    spaceId: context.spaceId,
    userId: context.userId,
    threadId: context.threadId,
    type,
    category: category || null,
    content,
    summary: content.length > 100 ? content.substring(0, 100) + "..." : content,
    importance,
  });

  return `Remembered (${type}): ${content.substring(0, 50)}${
    content.length > 50 ? "..." : ""
  }`;
};

export const recallHandler: ToolHandler = async (args, context) => {
  const query = args.query as string;
  const type = args.type as MemoryType | undefined;
  const limit = Math.min((args.limit as number) || 10, 50);

  const memoryResults = await searchMemories(
    context.db,
    context.spaceId,
    query,
    type,
    limit,
  );

  if (memoryResults.length === 0) {
    return `No memories found for: "${query}"`;
  }

  await bumpMemoryAccess(
    context.db,
    memoryResults.map((m) => m.id),
  );

  const lines = memoryResults.map((m) => {
    const typeEmoji =
      m.type === "episode" ? "📅" : m.type === "semantic" ? "💡" : "📋";
    const categoryStr = m.category ? ` [${m.category}]` : "";
    return `${typeEmoji}${categoryStr} ${m.content.substring(0, 100)}${
      m.content.length > 100 ? "..." : ""
    }`;
  });

  return `Found ${memoryResults.length} memories:\n\n${lines.join("\n\n")}`;
};

export const setReminderHandler: ToolHandler = async (args, context) => {
  const content = args.content as string;
  const triggerType = args.trigger_type as ReminderTriggerType;
  const triggerValue = args.trigger_value as string;
  const priority = (args.priority as ReminderPriority) || "normal";

  if (triggerType === "time") {
    const triggerDate = new Date(triggerValue);
    if (isNaN(triggerDate.getTime())) {
      throw new Error(
        'Invalid time format. Use ISO 8601 format (e.g., "2024-12-31T12:00:00Z")',
      );
    }
    if (triggerDate <= new Date()) {
      throw new Error("Trigger time must be in the future");
    }
  }

  await createReminder(context.db, {
    spaceId: context.spaceId,
    userId: context.userId,
    content,
    triggerType,
    triggerValue,
    priority,
  });

  let triggerDescription: string;
  switch (triggerType) {
    case "time":
      triggerDescription = `at ${triggerValue}`;
      break;
    case "condition":
      triggerDescription = `when: ${triggerValue}`;
      break;
    case "context":
      triggerDescription = `context: ${triggerValue}`;
      break;
  }

  return `Reminder set (${priority}): "${content}" - ${triggerDescription}`;
};

export const { tools: MEMORY_TOOLS, handlers: MEMORY_HANDLERS } = bindToolFamily("memory", {
  REMEMBER: rememberHandler,
  RECALL: recallHandler,
  SET_REMINDER: setReminderHandler,
});
