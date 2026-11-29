import { expect, test } from "bun:test";

import {
  MAX_PER_SKILL_INSTRUCTION_BYTES,
  MAX_TOTAL_SKILL_INSTRUCTION_BYTES,
} from "../skill-loader.ts";
import {
  activateSelectedSkills,
  resolveSkillPlan,
  type SkillContext,
  type SkillSelection,
} from "../skill-resolution.ts";

function selection(id: string, instructions: string): SkillSelection {
  return {
    score: 1,
    reasons: ["test"],
    skill: {
      id,
      name: id,
      description: id,
      instructions,
      triggers: [],
      source: "custom",
      activation_tags: [],
      execution_contract: {
        preferred_tools: [],
        durable_output_hints: [],
        output_modes: ["chat"],
        required_mcp_servers: [],
        template_ids: [],
      },
      availability: "available",
      availability_reasons: [],
    },
  } as SkillSelection;
}

test("skill activation enforces UTF-8 bytes inside the shared model reserve", () => {
  const multibyte = selection("multibyte", "あ".repeat(2_000));
  expect(
    activateSelectedSkills(
      [multibyte],
      MAX_TOTAL_SKILL_INSTRUCTION_BYTES,
      MAX_PER_SKILL_INSTRUCTION_BYTES,
    ),
  ).toHaveLength(0);

  const selected = activateSelectedSkills(
    [
      selection("one", "a".repeat(4_000)),
      selection("two", "b".repeat(4_000)),
      selection("three", "c".repeat(4_000)),
    ],
    MAX_TOTAL_SKILL_INSTRUCTION_BYTES,
    MAX_PER_SKILL_INSTRUCTION_BYTES,
  );
  expect(selected.map((skill) => skill.id)).toEqual(["one", "two"]);
});

test("skill plan selects available matches and keeps catalog contracts independent", () => {
  const available: SkillContext = {
    ...selection("files", "Handle workspace files").skill,
    triggers: ["files"],
    execution_contract: {
      preferred_tools: ["read_file"],
      durable_output_hints: ["workspace_file"],
      output_modes: ["chat"],
      required_mcp_servers: [],
      template_ids: [],
    },
  };
  const unavailable: SkillContext = {
    ...selection("remote", "Handle remote files").skill,
    triggers: ["files"],
    execution_contract: {
      ...available.execution_contract,
      required_mcp_servers: ["missing-server"],
    },
  };

  const plan = resolveSkillPlan([available, unavailable], {
    conversation: ["Please organize my files"],
    locale: "en",
    availableMcpServerNames: [],
    maxTotalInstructionBytes: 8192,
    maxPerSkillInstructionBytes: 4096,
  });

  expect(plan.availableSkills.map((skill) => skill.availability)).toEqual([
    "available",
    "unavailable",
  ]);
  expect(plan.selectableSkills.map((skill) => skill.id)).toEqual(["files"]);
  expect(plan.selectedSkills.map((entry) => entry.skill.id)).toEqual(["files"]);
  expect(plan.activatedSkills.map((skill) => skill.id)).toEqual(["files"]);
  plan.availableSkills[0].execution_contract.preferred_tools.push("other");
  expect(available.execution_contract.preferred_tools).toEqual(["read_file"]);
});
