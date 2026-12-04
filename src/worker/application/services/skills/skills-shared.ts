import type { SqlDatabaseBinding } from "../../../shared/types/bindings.ts";
import {
  getManagedSkillById,
  listLocalizedManagedSkills,
  type LocalizedManagedSkill,
  resolveSkillLocale,
} from "./managed-skills.ts";
import {
  applySkillAvailability,
  toSkillCatalogEntry,
} from "./skill-availability.ts";
import {
  cloneExecutionContract,
  type CustomSkillMetadata,
  type SkillCatalogEntry,
  type SkillContext,
  type SkillLocale,
} from "./skill-contracts.ts";
import { listSkillTemplates } from "./skill-templates.ts";
import { listMcpServers } from "../platform/mcp.ts";

export {
  formatSkill,
  parseSkillMetadata,
  parseTriggers,
  serializeSkillMetadata,
  SkillMetadataValidationError,
  type SkillMutationInput,
  type SkillRow,
  toCustomSkillContext,
  toSkillRow,
  validateSkillMetadataForWorkspace,
} from "./custom-skill-record.ts";

export type SkillLocaleInput = {
  preferredLocale?: string | null;
  acceptLanguage?: string | null;
  textSamples?: string[];
};

export type SkillAvailabilityDetails = {
  availableMcpServerNames: string[];
  availableTemplateIds: string[];
};

export function toAvailableManagedSkill(
  skill: LocalizedManagedSkill,
): SkillContext {
  return {
    ...skill,
    triggers: [...skill.triggers],
    activation_tags: [...skill.activation_tags],
    source: "managed",
    execution_contract: cloneExecutionContract(skill.execution_contract),
    availability: "available",
    availability_reasons: [],
  };
}

export async function getSkillAvailabilityDetails(
  db: SqlDatabaseBinding,
  spaceId: string,
): Promise<SkillAvailabilityDetails> {
  const templateIds = listSkillTemplates().map((template) => template.id);
  const enabledMcpServers = await listMcpServers(db, spaceId);

  return {
    availableMcpServerNames: enabledMcpServers
      .filter((server) => server.enabled)
      .map((server) => server.name),
    availableTemplateIds: templateIds,
  };
}

export async function listAvailableManagedSkillContexts(
  db: SqlDatabaseBinding,
  spaceId: string,
  locale: SkillLocale,
  availability?: SkillAvailabilityDetails,
): Promise<SkillContext[]> {
  const details = availability ??
    await getSkillAvailabilityDetails(db, spaceId);
  return applySkillAvailability(
    listLocalizedManagedSkills(locale).map(toAvailableManagedSkill),
    details,
  );
}

export {
  applySkillAvailability,
  getManagedSkillById,
  listLocalizedManagedSkills,
  resolveSkillLocale,
  toSkillCatalogEntry,
};
export type {
  CustomSkillMetadata,
  SkillCatalogEntry,
  SkillContext,
  SkillLocale,
};
