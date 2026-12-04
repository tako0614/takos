import type { ToolDefinition, ToolHandler } from "../tool-definitions.ts";
import { CUSTOM_TOOLS, mergeToolFamilies } from "./define-tools.ts";
import { MEMORY_HANDLERS, MEMORY_TOOLS } from "./memory.ts";
import { INFO_UNIT_HANDLERS, INFO_UNIT_TOOLS } from "./info-unit.ts";
import { WEB_HANDLERS, WEB_TOOLS } from "./web.ts";
import { ARTIFACT_HANDLERS, ARTIFACT_TOOLS } from "./artifact.ts";
import { AGENT_HANDLERS, AGENT_TOOLS } from "./agent.ts";
import { MCP_HANDLERS, MCP_TOOLS } from "./mcp.ts";
import {
  WORKSPACE_SKILL_HANDLERS,
  WORKSPACE_SKILL_TOOLS,
} from "./space-skills.ts";
import {
  WORKSPACE_SOURCE_HANDLERS,
  WORKSPACE_SOURCE_TOOLS,
} from "./space-source.ts";
import { DISCOVERY_HANDLERS, DISCOVERY_TOOLS } from "./discovery.ts";
import {
  CHAT_ATTACHMENT_HANDLERS,
  CHAT_ATTACHMENT_TOOLS,
} from "./chat-attachment.ts";

export { CUSTOM_TOOLS } from "./define-tools.ts";

// Keep all handler families eagerly registered for the execution resolver.
const { handlers: CUSTOM_HANDLERS_MAP } = mergeToolFamilies({
  memory: { tools: MEMORY_TOOLS, handlers: MEMORY_HANDLERS },
  "info-unit": { tools: INFO_UNIT_TOOLS, handlers: INFO_UNIT_HANDLERS },
  web: { tools: WEB_TOOLS, handlers: WEB_HANDLERS },
  artifact: { tools: ARTIFACT_TOOLS, handlers: ARTIFACT_HANDLERS },
  agent: { tools: AGENT_TOOLS, handlers: AGENT_HANDLERS },
  mcp: { tools: MCP_TOOLS, handlers: MCP_HANDLERS },
  "space-skills": {
    tools: WORKSPACE_SKILL_TOOLS,
    handlers: WORKSPACE_SKILL_HANDLERS,
  },
  "space-source": {
    tools: WORKSPACE_SOURCE_TOOLS,
    handlers: WORKSPACE_SOURCE_HANDLERS,
  },
  discovery: { tools: DISCOVERY_TOOLS, handlers: DISCOVERY_HANDLERS },
  "chat-attachment": { tools: CHAT_ATTACHMENT_TOOLS, handlers: CHAT_ATTACHMENT_HANDLERS },
});

export const CUSTOM_HANDLERS: Record<string, ToolHandler> = CUSTOM_HANDLERS_MAP;

export function getCustomTool(name: string): ToolDefinition | undefined {
  return CUSTOM_TOOLS.find((t) => t.name === name);
}

export function getCustomHandler(name: string): ToolHandler | undefined {
  return CUSTOM_HANDLERS[name];
}

export function isCustomTool(name: string): boolean {
  return name in CUSTOM_HANDLERS;
}
