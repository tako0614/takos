import type {
  ToolDefinition,
  ToolHandler,
  ToolParameter,
} from "../tool-definitions.ts";
import { normalizeSkillOutputMode } from "../../services/skills/skill-contracts.ts";
import { applyCustomToolPolicyMetadata } from "../tool-policy.ts";

/**
 * A single tool authored as one source of truth: its {@link ToolDefinition}
 * paired with the {@link ToolHandler} that runs it.
 */
export type ToolEntry = readonly [ToolDefinition, ToolHandler];

/**
 * The two parallel collections every leaf tool module used to hand-maintain:
 * an ordered `ToolDefinition[]` and a `Record<name, ToolHandler>`. Both are now
 * derived from a single {@link ToolEntry} list so the tool name can never drift
 * between the definition and the handler map.
 */
export interface DefinedTools {
  tools: ToolDefinition[];
  handlers: Record<string, ToolHandler>;
}

/**
 * Derive a module's `tools` array and `handlers` map from one combined list of
 * `[definition, handler]` pairs. The handler-map key is always the
 * definition's own `name`, so adding, renaming, or removing a tool only touches
 * a single entry. Duplicate tool names throw so collisions surface at module
 * load instead of silently shadowing a handler.
 */
export function defineTools(entries: readonly ToolEntry[]): DefinedTools {
  return collectToolEntries(entries);
}

type ToolGroup<T> = { tools: ToolDefinition[]; handlers: Record<string, T> };

function collectToolEntries<T>(
  entries: readonly (readonly [ToolDefinition, T])[],
): ToolGroup<T> {
  const tools: ToolDefinition[] = [];
  const handlers: Record<string, T> = {};

  for (const [definition, handler] of entries) {
    if (Object.prototype.hasOwnProperty.call(handlers, definition.name)) {
      throw new Error(`Duplicate custom tool name: ${definition.name}`);
    }
    tools.push(definition);
    handlers[definition.name] = handler;
  }

  return { tools, handlers };
}

/**
 * Merge several {@link DefinedTools} groups (e.g. an aggregator combining leaf
 * modules) into one, preserving order and rejecting duplicate tool names.
 */
export function mergeDefinedTools(groups: readonly DefinedTools[]): DefinedTools {
  return collectToolGroups(groups);
}

function collectToolGroups<T>(
  groups: readonly ToolGroup<T>[],
): ToolGroup<T> {
  const tools: ToolDefinition[] = [];
  const handlers: Record<string, T> = {};

  for (const group of groups) {
    for (const tool of group.tools) {
      if (Object.prototype.hasOwnProperty.call(handlers, tool.name)) {
        throw new Error(`Duplicate custom tool name: ${tool.name}`);
      }
      tools.push(tool);
    }
    for (const [name, handler] of Object.entries(group.handlers)) {
      handlers[name] = handler;
    }
  }

  return { tools, handlers };
}

export const REMEMBER: ToolDefinition = {
  name: "remember",
  description:
    "Store important information in memory for future reference. Use this to save facts, procedures, or experiences that should be remembered.",
  category: "memory",
  namespace: "memory",
  family: "memory.core",
  risk_level: "none",
  side_effects: true,
  parameters: {
    type: "object",
    properties: {
      content: {
        type: "string",
        description: "The information to remember",
      },
      type: {
        type: "string",
        description:
          'Memory type: "episode" (experiences/events), "semantic" (facts/knowledge), "procedural" (methods/preferences)',
        enum: ["episode", "semantic", "procedural"],
      },
      importance: {
        type: "number",
        description: "Importance score from 0 to 1 (optional, default: 0.5)",
      },
      category: {
        type: "string",
        description:
          'Category for organization (optional, e.g., "project", "user", "workflow")',
      },
    },
    required: ["content", "type"],
  },
};

export const RECALL: ToolDefinition = {
  name: "recall",
  description:
    "Search memories for relevant information. Returns matching memories based on query.",
  category: "memory",
  namespace: "memory",
  family: "memory.core",
  risk_level: "none",
  side_effects: false,
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Search query to find relevant memories",
      },
      type: {
        type: "string",
        description: "Filter by memory type (optional)",
        enum: ["episode", "semantic", "procedural"],
      },
      limit: {
        type: "number",
        description: "Maximum number of results (optional, default: 10)",
      },
    },
    required: ["query"],
  },
};

export const SET_REMINDER: ToolDefinition = {
  name: "set_reminder",
  description:
    "Create a reminder record for the user to review later. This stores the trigger metadata but does not promise automatic notification or condition evaluation.",
  category: "memory",
  namespace: "memory",
  family: "memory.core",
  risk_level: "none",
  side_effects: true,
  parameters: {
    type: "object",
    properties: {
      content: {
        type: "string",
        description: "What to remind about",
      },
      trigger_type: {
        type: "string",
        description:
          'When to trigger: "time" (at specific time), "condition" (when condition is met), "context" (when topic comes up)',
        enum: ["time", "condition", "context"],
      },
      trigger_value: {
        type: "string",
        description:
          "Trigger details - ISO timestamp for time, condition description, or context keywords",
      },
      priority: {
        type: "string",
        description: 'Priority level (optional, default: "normal")',
        enum: ["low", "normal", "high", "critical"],
      },
    },
    required: ["content", "trigger_type", "trigger_value"],
  },
};

export const INFO_UNIT_SEARCH: ToolDefinition = {
  name: "info_unit_search",
  description:
    "Search the Workspace's derived index of completed agent-run events and outputs. This does not search explicit remember/recall memories.",
  category: "memory",
  namespace: "memory",
  family: "memory.search",
  risk_level: "none",
  side_effects: false,
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Search query for relevant info units",
      },
      limit: {
        type: "number",
        description: "Maximum results (default: 5, max: 20)",
      },
      min_score: {
        type: "number",
        description: "Minimum vector similarity score (default: 0.5)",
      },
    },
    required: ["query"],
  },
};

export const WEB_FETCH: ToolDefinition = {
  name: "web_fetch",
  description: "Fetch content from a URL. Returns the page content as text.",
  category: "web",
  namespace: "web",
  family: "web.fetch",
  risk_level: "low",
  side_effects: false,
  required_capabilities: ["egress.http"],
  parameters: {
    type: "object",
    properties: {
      url: {
        type: "string",
        description: "URL to fetch",
      },
      extract: {
        type: "string",
        description:
          'What to extract: "text" (all text), "main" (main content), "links" (all links)',
        enum: ["text", "main", "links"],
      },
    },
    required: ["url"],
  },
};

export const CREATE_ARTIFACT: ToolDefinition = {
  name: "create_artifact",
  description:
    "Create an artifact (code, document, report, etc.) as output of this run. Artifacts are displayed to the user and can be downloaded.",
  category: "artifact",
  namespace: "artifact",
  family: "artifact.create",
  risk_level: "none",
  side_effects: true,
  parameters: {
    type: "object",
    properties: {
      type: {
        type: "string",
        description: "Artifact type",
        enum: ["code", "config", "doc", "patch", "report", "other"],
      },
      title: {
        type: "string",
        description: "Title of the artifact",
      },
      content: {
        type: "string",
        description: "Content of the artifact",
      },
    },
    required: ["type", "title", "content"],
  },
};

export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;

export const MAX_WAIT_TIMEOUT_MS = 240_000;

export const SPAWN_AGENT: ToolDefinition = {
  name: "spawn_agent",
  description:
    "Spawn a sub-agent to execute an independent delegated task concurrently in a dedicated child thread. " +
    "Prefer using this early for meaningful parallel side work, then use wait_agent when the parent run needs the child result.",
  category: "agent",
  namespace: "agent",
  family: "agent.spawn",
  risk_level: "medium",
  side_effects: true,
  parameters: {
    type: "object",
    properties: {
      task: {
        type: "string",
        description:
          "Clear, self-contained instructions for the sub-agent to execute.",
      },
      goal: {
        type: "string",
        description: "Higher-level goal for the delegated work (optional).",
      },
      deliverable: {
        type: "string",
        description:
          "Expected output or artifact from the delegated work (optional).",
      },
      constraints: {
        type: "array",
        description: "Constraints the sub-agent must respect (optional).",
        items: {
          type: "string",
          description: "Constraint string",
        },
      },
      context: {
        type: "array",
        description:
          "Relevant findings or facts to pass explicitly to the sub-agent (optional).",
        items: {
          type: "string",
          description: "Context item",
        },
      },
      acceptance_criteria: {
        type: "array",
        description: "Checks the delegated result should satisfy (optional).",
        items: {
          type: "string",
          description: "Acceptance criterion",
        },
      },
      product_hint: {
        type: "string",
        description: "Product hint for the delegated work (optional).",
        enum: ["takos", "yurucommu", "roadtome"],
      },
      locale: {
        type: "string",
        description: "Preferred locale for the delegated work (optional).",
        enum: ["ja", "en"],
      },
      agent_type: {
        type: "string",
        description:
          'Agent type for the sub-agent (optional, default: "default")',
      },
      model: {
        type: "string",
        description:
          "LLM model for the sub-agent (optional, inherits space default if omitted)",
      },
    },
    required: ["task"],
  },
};

export const WAIT_AGENT: ToolDefinition = {
  name: "wait_agent",
  description: "Wait for a child sub-agent run spawned by the current run. " +
    "Returns terminal status and summarized results when complete, or a timeout status if still running.",
  category: "agent",
  namespace: "agent",
  family: "agent.spawn",
  risk_level: "none",
  side_effects: false,
  parameters: {
    type: "object",
    properties: {
      run_id: {
        type: "string",
        description: "Child run ID returned by spawn_agent",
      },
      timeout_ms: {
        type: "number",
        description:
          `How long to wait in milliseconds (optional, default: ${DEFAULT_WAIT_TIMEOUT_MS}, max: ${MAX_WAIT_TIMEOUT_MS})`,
      },
    },
    required: ["run_id"],
  },
};

export const MCP_ADD_SERVER: ToolDefinition = {
  name: "mcp_add_server",
  description:
    "Register an external MCP (Model Context Protocol) server so its tools become available in this Workspace. " +
    "If the server requires OAuth authentication, this tool will return an auth_url that the user must visit to grant access. " +
    "After authorization, the user must review and enable each external tool in Connections before the agent can use it.",
  category: "mcp",
  namespace: "mcp",
  family: "mcp.manage",
  risk_level: "medium",
  side_effects: true,
  required_capabilities: ["egress.http"],
  tool_class: "space_mapped",
  operation_id: "mcp_server.create",
  parameters: {
    type: "object",
    properties: {
      url: {
        type: "string",
        description: "The base URL of the MCP server (must be HTTPS)",
      },
      name: {
        type: "string",
        description:
          "A short identifier for this server (alphanumeric + underscore, max 64 chars)",
      },
      scope: {
        type: "string",
        description: "Optional OAuth scope(s) to request (space-separated)",
      },
    },
    required: ["url", "name"],
  },
};

export const MCP_LIST_SERVERS: ToolDefinition = {
  name: "mcp_list_servers",
  description:
    "List all registered MCP servers for this Workspace, including their status.",
  category: "mcp",
  namespace: "mcp",
  family: "mcp.manage",
  risk_level: "none",
  side_effects: false,
  tool_class: "space_mapped",
  operation_id: "mcp_server.list",
  parameters: {
    type: "object",
    properties: {},
    required: [],
  },
};

export const MCP_REMOVE_SERVER: ToolDefinition = {
  name: "mcp_remove_server",
  description: "Remove a registered MCP server from this Workspace by id.",
  category: "mcp",
  namespace: "mcp",
  family: "mcp.manage",
  risk_level: "medium",
  side_effects: true,
  tool_class: "space_mapped",
  operation_id: "mcp_server.delete",
  parameters: {
    type: "object",
    properties: {
      id: {
        type: "string",
        description: "MCP server id",
      },
    },
    required: ["id"],
  },
};

export const MCP_UPDATE_SERVER: ToolDefinition = {
  name: "mcp_update_server",
  description: "Rename or enable/disable a registered MCP server.",
  category: "mcp",
  namespace: "mcp",
  family: "mcp.manage",
  risk_level: "medium",
  side_effects: true,
  tool_class: "space_mapped",
  operation_id: "mcp_server.update",
  parameters: {
    type: "object",
    properties: {
      id: {
        type: "string",
        description: "MCP server ID",
      },
      name: {
        type: "string",
        description: "Optional new server name",
      },
      enabled: {
        type: "boolean",
        description: "Optional enabled status",
      },
    },
    required: ["id"],
  },
};

const SKILL_OUTPUT_MODE_SCHEMA_ENUM = [
  "chat",
  "text",
  "structured",
  "artifact",
  "reminder",
  "repo",
  "app",
  "workspace_file",
].filter((mode) => normalizeSkillOutputMode(mode)) as string[];

const SKILL_METADATA_SCHEMA: ToolParameter = {
  type: "object",
  description:
    "Optional structured metadata for skill selection and execution planning.",
  properties: {
    locale: {
      type: "string",
      enum: ["ja", "en"] as string[],
      description: "Preferred locale for this custom skill.",
    },
    category: {
      type: "string",
      enum: [
        "research",
        "writing",
        "planning",
        "slides",
        "software",
      ] as string[],
      description: "Optional category hint for resolver scoring.",
    },
    activation_tags: {
      type: "array",
      description:
        "Optional activation tags that help the resolver match this skill.",
      items: { type: "string", description: "Activation tag" },
    },
    execution_contract: {
      type: "object",
      description:
        "Optional execution contract hints for preferred tools and durable outputs.",
      properties: {
        preferred_tools: {
          type: "array",
          description: "Preferred tools for this skill.",
          items: { type: "string", description: "Preferred tool name" },
        },
        durable_output_hints: {
          type: "array",
          description:
            "Durable outputs this skill prefers to create or update.",
          items: {
            type: "string",
            enum: [
              "artifact",
              "reminder",
              "repo",
              "app",
              "workspace_file",
            ] as string[],
            description: "Durable output hint",
          },
        },
        output_modes: {
          type: "array",
          description:
            "Output modes this skill can satisfy. text and structured are accepted aliases for chat.",
          items: {
            type: "string",
            enum: SKILL_OUTPUT_MODE_SCHEMA_ENUM,
            description: "Output mode",
          },
        },
        required_mcp_servers: {
          type: "array",
          description: "Required MCP server names.",
          items: { type: "string", description: "Required MCP server name" },
        },
        template_ids: {
          type: "array",
          description: "Template identifiers associated with this skill.",
          items: { type: "string", description: "Template identifier" },
        },
      },
    },
  },
};

export const SKILL_LIST: ToolDefinition = {
  name: "skill_list",
  description: "List custom skills configured for this Workspace.",
  category: "space",
  namespace: "workspace.skills",
  family: "workspace.skills.ops",
  risk_level: "none",
  side_effects: false,
  tool_class: "space_mapped",
  operation_id: "skill.list",
  parameters: {
    type: "object",
    properties: {},
  },
};

export const SKILL_GET: ToolDefinition = {
  name: "skill_get",
  description: "Get a custom skill in this Workspace by id.",
  category: "space",
  namespace: "workspace.skills",
  family: "workspace.skills.ops",
  risk_level: "none",
  side_effects: false,
  tool_class: "space_mapped",
  operation_id: "skill.get",
  parameters: {
    type: "object",
    properties: {
      skill_id: {
        type: "string",
        description: "Skill id",
      },
    },
    required: ["skill_id"],
  },
};

export const SKILL_CREATE: ToolDefinition = {
  name: "skill_create",
  description: "Create a new custom skill in this Workspace.",
  category: "space",
  namespace: "workspace.skills",
  family: "workspace.skills.ops",
  risk_level: "low",
  side_effects: true,
  tool_class: "space_mapped",
  operation_id: "skill.create",
  parameters: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "Skill name",
      },
      description: {
        type: "string",
        description: "Optional skill description",
      },
      instructions: {
        type: "string",
        description: "Skill instructions",
      },
      triggers: {
        type: "array",
        description: "Optional trigger phrases",
        items: {
          type: "string",
          description: "Trigger phrase",
        },
      },
      metadata: SKILL_METADATA_SCHEMA,
    },
    required: ["name", "instructions"],
  },
};

export const SKILL_UPDATE: ToolDefinition = {
  name: "skill_update",
  description: "Update an existing custom skill in this Workspace by id.",
  category: "space",
  namespace: "workspace.skills",
  family: "workspace.skills.ops",
  risk_level: "low",
  side_effects: true,
  tool_class: "space_mapped",
  operation_id: "skill.update",
  parameters: {
    type: "object",
    properties: {
      skill_id: {
        type: "string",
        description: "Existing skill id",
      },
      name: {
        type: "string",
        description: "Updated skill name",
      },
      description: {
        type: "string",
        description: "Updated description",
      },
      instructions: {
        type: "string",
        description: "Updated instructions",
      },
      triggers: {
        type: "array",
        description: "Updated trigger phrases",
        items: {
          type: "string",
          description: "Trigger phrase",
        },
      },
      metadata: SKILL_METADATA_SCHEMA,
      enabled: {
        type: "boolean",
        description: "Updated enabled flag",
      },
    },
    required: ["skill_id"],
  },
};

export const SKILL_TOGGLE: ToolDefinition = {
  name: "skill_toggle",
  description: "Enable or disable a custom skill in this Workspace by id.",
  category: "space",
  namespace: "workspace.skills",
  family: "workspace.skills.ops",
  risk_level: "low",
  side_effects: true,
  tool_class: "space_mapped",
  operation_id: "skill.toggle",
  parameters: {
    type: "object",
    properties: {
      skill_id: {
        type: "string",
        description: "Skill id",
      },
      enabled: {
        type: "boolean",
        description: "Whether the skill should be enabled",
      },
    },
    required: ["skill_id", "enabled"],
  },
};

export const SKILL_DELETE: ToolDefinition = {
  name: "skill_delete",
  description: "Delete a custom skill in this Workspace by id.",
  category: "space",
  namespace: "workspace.skills",
  family: "workspace.skills.ops",
  risk_level: "medium",
  side_effects: true,
  tool_class: "space_mapped",
  operation_id: "skill.delete",
  parameters: {
    type: "object",
    properties: {
      skill_id: {
        type: "string",
        description: "Skill id",
      },
    },
    required: ["skill_id"],
  },
};

export const STORE_SORT_OPTIONS = [
  "trending",
  "new",
  "stars",
  "updated",
  "downloads",
] as const;

export const STORE_TYPE_OPTIONS = ["all", "repo", "deployable-app"] as const;

export const STORE_SEARCH: ToolDefinition = {
  name: "store_search",
  description:
    "Search configured catalogs for public Git sources and installable OpenTofu Capsules. This is discovery-only and never installs, forks, or deploys a result.",
  category: "space",
  namespace: "catalog",
  family: "catalog.search",
  risk_level: "none",
  side_effects: false,
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Search query; omit to browse the selected sort order",
      },
      type: {
        type: "string",
        description: "Catalog item type filter",
        enum: [...STORE_TYPE_OPTIONS],
      },
      sort: {
        type: "string",
        description: "Sort order",
        enum: [...STORE_SORT_OPTIONS],
      },
      limit: {
        type: "number",
        description: "Maximum results (default: 10, max: 20)",
      },
      category: { type: "string", description: "Optional category filter" },
      language: { type: "string", description: "Optional language filter" },
      license: { type: "string", description: "Optional license filter" },
      since: {
        type: "string",
        description: "Optional updated-since filter in YYYY-MM-DD format",
      },
      tags: {
        type: "string",
        description: "Optional comma-separated tag filter",
      },
      certified_only: {
        type: "boolean",
        description: "Only return certified Capsules",
      },
    },
  },
};

export const TOOLBOX: ToolDefinition = {
  name: "toolbox",
  description:
    "Search and use tools from Takos, installed Capsules, registered external MCP servers, and workflow manuals. Use search, describe, call, or families.",
  category: "space",
  namespace: "discovery",
  family: "discovery.toolbox",
  risk_level: "medium",
  side_effects: true,
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        description: "Toolbox operation",
        enum: ["search", "describe", "call", "families"],
      },
      query: {
        type: "string",
        description: "Natural-language query for search",
      },
      limit: { type: "number", description: "Maximum search results" },
      tool_name: {
        type: "string",
        description: "Tool or manual name for describe/call",
      },
      tool_names: {
        type: "array",
        description: "Tool or manual names for describe",
        items: { type: "string", description: "Tool or manual name" },
      },
      arguments: {
        type: "object",
        description: "Arguments passed to a target tool for call",
      },
    },
    required: ["action"],
  },
};

export const CHAT_ATTACHMENT_READ: ToolDefinition = {
  name: "chat_attachment_read",
  description:
    "Read a small Takos chat attachment (up to 128 KiB) by the file_id shown in the current thread's Attachment metadata. Larger or specialized files require an installed document/computer capability. This is limited to files actually attached under this thread's /chat-attachments path; it is not a general workspace-storage or installed takos-storage tool.",
  category: "space",
  namespace: "chat.attachments",
  family: "chat.attachments.read",
  risk_level: "none",
  side_effects: false,
  tool_class: "space_mapped",
  operation_id: "space_storage.read",
  parameters: {
    type: "object",
    properties: {
      file_id: {
        type: "string",
        description:
          "The exact file_id from Attachment metadata in a user message in this thread.",
      },
    },
    required: ["file_id"],
  },
};

const TOOL_FAMILIES = {
  memory: { REMEMBER, RECALL, SET_REMINDER },
  "info-unit": { INFO_UNIT_SEARCH },
  web: { WEB_FETCH },
  artifact: { CREATE_ARTIFACT },
  agent: { SPAWN_AGENT, WAIT_AGENT },
  mcp: {
    MCP_ADD_SERVER,
    MCP_LIST_SERVERS,
    MCP_UPDATE_SERVER,
    MCP_REMOVE_SERVER,
  },
  "space-skills": {
    SKILL_LIST,
    SKILL_GET,
    SKILL_CREATE,
    SKILL_UPDATE,
    SKILL_TOGGLE,
    SKILL_DELETE,
  },
  "space-source": { STORE_SEARCH },
  discovery: { TOOLBOX },
  "chat-attachment": { CHAT_ATTACHMENT_READ },
} satisfies Record<string, Record<string, ToolDefinition>>;

type ToolFamilies = typeof TOOL_FAMILIES;
type ToolFamily = keyof ToolFamilies;

const toolFamilyNames = Object.keys(TOOL_FAMILIES) as ToolFamily[];

export function bindToolFamily<K extends ToolFamily>(
  name: K,
  handlers: Record<keyof ToolFamilies[K], ToolHandler>,
): DefinedTools {
  const definitions = TOOL_FAMILIES[name];
  const members = Object.keys(definitions) as (keyof ToolFamilies[K])[];
  return defineTools(
    members.map((member) => [
      definitions[member] as ToolDefinition,
      handlers[member],
    ]),
  );
}

export function mergeToolFamilies(
  groups: Record<ToolFamily, DefinedTools>,
): DefinedTools {
  return mergeDefinedTools(toolFamilyNames.map((name) => groups[name]));
}

// Check names inside each family before merging across families, just as the
// execution registry does. The policy pass keeps sharing the raw nested schemas.
const { tools: rawTools } = collectToolGroups(
  toolFamilyNames.map((name) =>
    collectToolEntries(
      Object.values(TOOL_FAMILIES[name]).map((tool) => [tool, tool]),
    ),
  ),
);

export const CUSTOM_TOOLS: ToolDefinition[] =
  applyCustomToolPolicyMetadata(rawTools);
