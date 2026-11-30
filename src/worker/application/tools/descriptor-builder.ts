import type { ToolDefinition } from "./tool-definitions.ts";
import type {
  CapabilityDescriptor,
  CapabilityNamespace,
} from "./capability-types.ts";

/** Derive tags from a tool's category + namespace metadata. */
function deriveToolTags(tool: ToolDefinition): string[] {
  const tags: string[] = [tool.category];
  if (tool.namespace) {
    tags.push(tool.namespace);
  }
  if (tool.family) {
    tags.push(tool.family);
  }
  if (tool.required_capabilities) {
    tags.push(...tool.required_capabilities);
  }
  return [...new Set(tags)];
}

/** Convert a ToolDefinition to a CapabilityDescriptor. */
export function buildToolDescriptor(
  tool: ToolDefinition,
): CapabilityDescriptor {
  const namespace = (tool.namespace as CapabilityNamespace | undefined) ??
    (tool.category as CapabilityNamespace);
  const family = tool.family;
  const risk_level = tool.risk_level ?? "none";
  const side_effects = tool.side_effects ?? false;
  return {
    id: `tool:${tool.name}`,
    kind: "tool",
    namespace,
    name: tool.name,
    summary: tool.description,
    tags: deriveToolTags(tool),
    family,
    risk_level,
    side_effects,
    required_tool_policy_tiers: tool.required_tool_policy_tiers,
    required_capabilities: tool.required_capabilities,
    source: "custom",
    discoverable: true,
    selectable: true,
  };
}
