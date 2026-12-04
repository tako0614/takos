import {
  type CustomSkillMetadata,
  type DurableOutputHint,
  isSkillLocale,
  type ManagedSkillCategory,
  normalizeSkillOutputMode,
  normalizeSkillOutputModes,
  type SkillLocale,
} from "./skill-contracts.ts";

const VALID_DURABLE_OUTPUT_HINTS: DurableOutputHint[] = [
  "artifact",
  "reminder",
  "repo",
  "app",
  "workspace_file",
];
const VALID_CATEGORIES: ManagedSkillCategory[] = [
  "research",
  "writing",
  "planning",
  "slides",
  "software",
];

export interface CustomSkillMetadataValidationResult {
  normalized: CustomSkillMetadata;
  fieldErrors: Record<string, string>;
}

export function normalizeCustomSkillMetadata(
  input: unknown,
): CustomSkillMetadata {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {};
  }

  const raw = input as Record<string, unknown>;
  const activationTags = Array.isArray(raw.activation_tags)
    ? raw.activation_tags.map((item) => String(item).trim()).filter(Boolean)
      .slice(0, 20)
    : [];

  const executionRaw =
    raw.execution_contract && typeof raw.execution_contract === "object" &&
      !Array.isArray(raw.execution_contract)
      ? raw.execution_contract as Record<string, unknown>
      : {};

  const preferredTools = Array.isArray(executionRaw.preferred_tools)
    ? executionRaw.preferred_tools.map((item) => String(item).trim()).filter(
      Boolean,
    ).slice(0, 20)
    : [];
  const durableOutputs = Array.isArray(executionRaw.durable_output_hints)
    ? executionRaw.durable_output_hints
      .map((item) => String(item).trim())
      .filter((item): item is DurableOutputHint =>
        VALID_DURABLE_OUTPUT_HINTS.includes(item as DurableOutputHint)
      )
      .slice(0, 10)
    : [];
  const outputModes = Array.isArray(executionRaw.output_modes)
    ? normalizeSkillOutputModes(executionRaw.output_modes).slice(0, 10)
    : [];
  const requiredMcpServers = Array.isArray(executionRaw.required_mcp_servers)
    ? executionRaw.required_mcp_servers.map((item) => String(item).trim())
      .filter(Boolean).slice(0, 20)
    : [];
  const templateIds = Array.isArray(executionRaw.template_ids)
    ? executionRaw.template_ids.map((item) => String(item).trim()).filter(
      Boolean,
    ).slice(0, 20)
    : [];

  return {
    locale: isSkillLocale(typeof raw.locale === "string" ? raw.locale : null)
      ? raw.locale as SkillLocale
      : undefined,
    category: typeof raw.category === "string" &&
        VALID_CATEGORIES.includes(raw.category as ManagedSkillCategory)
      ? raw.category as ManagedSkillCategory
      : undefined,
    activation_tags: activationTags,
    execution_contract: {
      preferred_tools: preferredTools,
      durable_output_hints: durableOutputs,
      output_modes: outputModes,
      required_mcp_servers: requiredMcpServers,
      template_ids: templateIds,
    },
  };
}

export function validateCustomSkillMetadata(
  input: unknown,
): CustomSkillMetadataValidationResult {
  const fieldErrors: Record<string, string> = {};

  if (input && (typeof input !== "object" || Array.isArray(input))) {
    fieldErrors.metadata = "metadata must be an object";
    return { normalized: {}, fieldErrors };
  }

  const raw = (input ?? {}) as Record<string, unknown>;

  if (
    raw.locale !== undefined &&
    !isSkillLocale(typeof raw.locale === "string" ? raw.locale : null)
  ) {
    fieldErrors.locale = "locale must be ja or en";
  }

  if (
    raw.category !== undefined &&
    (typeof raw.category !== "string" ||
      !VALID_CATEGORIES.includes(raw.category as ManagedSkillCategory))
  ) {
    fieldErrors.category =
      "category must be one of research, writing, planning, slides, software";
  }

  if (
    raw.activation_tags !== undefined && !Array.isArray(raw.activation_tags)
  ) {
    fieldErrors.activation_tags = "activation_tags must be an array of strings";
  }

  const executionRaw =
    raw.execution_contract && typeof raw.execution_contract === "object" &&
      !Array.isArray(raw.execution_contract)
      ? raw.execution_contract as Record<string, unknown>
      : raw.execution_contract === undefined
      ? null
      : "invalid";

  if (executionRaw === "invalid") {
    fieldErrors.execution_contract = "execution_contract must be an object";
  } else if (executionRaw) {
    if (
      executionRaw.preferred_tools !== undefined &&
      !Array.isArray(executionRaw.preferred_tools)
    ) {
      fieldErrors["execution_contract.preferred_tools"] =
        "preferred_tools must be an array of strings";
    }
    if (
      executionRaw.durable_output_hints !== undefined &&
      (!Array.isArray(executionRaw.durable_output_hints) ||
        executionRaw.durable_output_hints.some((item) =>
          !VALID_DURABLE_OUTPUT_HINTS.includes(
            String(item).trim() as DurableOutputHint,
          )
        ))
    ) {
      fieldErrors["execution_contract.durable_output_hints"] =
        "durable_output_hints contains an invalid value";
    }
    if (
      executionRaw.output_modes !== undefined &&
      (!Array.isArray(executionRaw.output_modes) ||
        executionRaw.output_modes.some((item) =>
          normalizeSkillOutputMode(item) === null
        ))
    ) {
      fieldErrors["execution_contract.output_modes"] =
        "output_modes contains an invalid value";
    }
    if (
      executionRaw.required_mcp_servers !== undefined &&
      !Array.isArray(executionRaw.required_mcp_servers)
    ) {
      fieldErrors["execution_contract.required_mcp_servers"] =
        "required_mcp_servers must be an array of strings";
    }
    if (
      executionRaw.template_ids !== undefined &&
      !Array.isArray(executionRaw.template_ids)
    ) {
      fieldErrors["execution_contract.template_ids"] =
        "template_ids must be an array of strings";
    }
  }

  return {
    normalized: normalizeCustomSkillMetadata(input),
    fieldErrors,
  };
}
