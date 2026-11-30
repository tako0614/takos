import type { SqlDatabaseBinding } from "../../../shared/types/bindings.ts";
import { logWarn } from "../../../shared/utils/logger.ts";
import type {
  CapabilityDescriptor,
  CapabilityNamespace,
} from "../../tools/capability-types.ts";
import { getSpaceLocale } from "../identity/locale.ts";
import { listEnabledCustomSkillContext } from "../source/skills.ts";
import {
  listLocalizedManagedSkills,
  type LocalizedManagedSkill,
  resolveSkillLocale,
} from "../skills/managed-skills.ts";
import type { SkillExecutionContract } from "../skills/skill-contracts.ts";

export async function loadSkillCapabilityDescriptors(
  db: SqlDatabaseBinding,
  spaceId: string,
): Promise<CapabilityDescriptor[]> {
  try {
    const locale = resolveSkillLocale({
      preferredLocale: await getSpaceLocale(db, spaceId),
    });
    const managedManuals =
      listLocalizedManagedSkills(locale).map(buildSkillDescriptor);
    const customManuals = (await listEnabledCustomSkillContext(db, spaceId))
      .map(buildCustomSkillDescriptor);
    return [...managedManuals, ...customManuals];
  } catch (error) {
    logWarn("Failed to load manual descriptors for toolbox", {
      module: "tools/executor",
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/** Convert a LocalizedManagedSkill to a CapabilityDescriptor. */
function buildSkillDescriptor(
  skill: LocalizedManagedSkill,
): CapabilityDescriptor {
  return {
    id: `skill:${skill.id}`,
    kind: "skill",
    namespace: categoryToNamespace(skill.category),
    name: skill.name ?? skill.id,
    summary: skill.description ?? "",
    instructions: skill.instructions,
    recommended_tools: [...skill.execution_contract.preferred_tools],
    output_modes: [...skill.execution_contract.output_modes],
    durable_output_hints: [...skill.execution_contract.durable_output_hints],
    tags: [
      "manual",
      "workflow",
      "guide",
      "instructions",
      "取説",
      "手順",
      skill.category,
      ...skill.activation_tags,
      ...skill.execution_contract.preferred_tools,
      ...(skill.triggers ?? []).slice(0, 5),
    ],
    triggers: skill.triggers ?? [],
    family: `skill.${skill.category}`,
    risk_level: "none",
    side_effects: false,
    source: "managed_skill",
    discoverable: true,
    selectable: false,
  };
}

/** Convert a custom skill row (minimal shape) to a CapabilityDescriptor. */
function buildCustomSkillDescriptor(skill: {
  id: string;
  name: string;
  description: string;
  instructions?: string;
  triggers?: string[];
  category?: string;
  activation_tags?: string[];
  execution_contract?: SkillExecutionContract;
}): CapabilityDescriptor {
  const triggers = skill.triggers ?? [];
  const contract = skill.execution_contract;
  return {
    id: `skill:${skill.id}`,
    kind: "skill",
    namespace: categoryToNamespace(skill.category),
    name: skill.name,
    summary: skill.description,
    instructions: skill.instructions,
    recommended_tools: [...(contract?.preferred_tools ?? [])],
    output_modes: [...(contract?.output_modes ?? [])],
    durable_output_hints: [...(contract?.durable_output_hints ?? [])],
    tags: [
      "manual",
      "workflow",
      "guide",
      "instructions",
      "取説",
      "手順",
      skill.category ?? "custom",
      ...(skill.activation_tags ?? []),
      ...(contract?.preferred_tools ?? []),
      ...triggers.slice(0, 5),
    ],
    triggers,
    family: `skill.${skill.category ?? "custom"}`,
    risk_level: "none",
    side_effects: false,
    source: "custom_skill",
    discoverable: true,
    selectable: false,
  };
}

function categoryToNamespace(category?: string): CapabilityNamespace {
  switch (category) {
    case "research":
      return "web";
    case "writing":
    case "planning":
    case "slides":
      return "artifact";
    case "software":
      return "repo";
    default:
      return "discovery";
  }
}
