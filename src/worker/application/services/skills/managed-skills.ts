import type {
  ManagedSkillCategory,
  SkillExecutionContract,
  SkillLocale,
} from "./skill-contracts.ts";
import { isSkillLocale } from "./skill-contracts.ts";
import {
  planningStructurerEnMarkdown,
  planningStructurerJaMarkdown,
  repoAppOperatorEnMarkdown,
  repoAppOperatorJaMarkdown,
  researchBriefEnMarkdown,
  researchBriefJaMarkdown,
  slidesAuthorEnMarkdown,
  slidesAuthorJaMarkdown,
  writingDraftEnMarkdown,
  writingDraftJaMarkdown,
} from "../../prompt-assets.generated.ts";

export { isSkillLocale };
export {
  type CustomSkillMetadataValidationResult,
  normalizeCustomSkillMetadata,
  validateCustomSkillMetadata,
} from "./custom-skill-metadata.ts";

interface ManagedSkillLocaleContent {
  name: string;
  description: string;
  instructions: string;
  triggers: string[];
}

export interface ManagedSkillDefinition {
  id: string;
  version: string;
  category: ManagedSkillCategory;
  priority: number;
  activation_tags: string[];
  execution_contract: SkillExecutionContract;
  locales: Record<SkillLocale, ManagedSkillLocaleContent>;
}

export interface LocalizedManagedSkill {
  id: string;
  version: string;
  locale: SkillLocale;
  category: ManagedSkillCategory;
  priority: number;
  activation_tags: string[];
  execution_contract: SkillExecutionContract;
  name: string;
  description: string;
  instructions: string;
  triggers: string[];
}

const MANAGED_SKILLS: ManagedSkillDefinition[] = [
  {
    id: "research-brief",
    version: "1.0.0",
    category: "research",
    priority: 100,
    activation_tags: ["research", "summary", "evidence", "comparison"],
    execution_contract: {
      preferred_tools: [
        "web_fetch",
        "toolbox",
        "create_artifact",
      ],
      durable_output_hints: ["artifact"],
      output_modes: ["chat", "artifact"],
      required_mcp_servers: [],
      template_ids: ["research-brief"],
    },
    locales: {
      ja: {
        name: "調査ブリーフ",
        description: "トピックを調査し、根拠を比較しながら要点を整理して返す。",
        instructions: researchBriefJaMarkdown.trim(),
        triggers: [
          "調査",
          "リサーチ",
          "要約",
          "比較",
          "根拠",
          "出典",
          "ファクトチェック",
          "分析",
        ],
      },
      en: {
        name: "Research Brief",
        description:
          "Investigate a topic, gather evidence, compare sources, and summarize the result clearly.",
        instructions: researchBriefEnMarkdown.trim(),
        triggers: [
          "research",
          "investigate",
          "analyze",
          "compare",
          "summarize",
          "sources",
          "fact check",
        ],
      },
    },
  },
  {
    id: "writing-draft",
    version: "1.0.0",
    category: "writing",
    priority: 90,
    activation_tags: ["writing", "draft", "rewrite", "communication"],
    execution_contract: {
      preferred_tools: ["create_artifact"],
      durable_output_hints: ["artifact"],
      output_modes: ["chat", "artifact"],
      required_mcp_servers: [],
      template_ids: ["writing-draft"],
    },
    locales: {
      ja: {
        name: "文章ドラフト",
        description:
          "ラフな意図を文書、メール、レポート、投稿文の形に落とし込む。",
        instructions: writingDraftJaMarkdown.trim(),
        triggers: [
          "文章",
          "ドラフト",
          "下書き",
          "書いて",
          "書き直し",
          "メール",
          "レポート",
          "記事",
          "投稿",
        ],
      },
      en: {
        name: "Writing Draft",
        description:
          "Turn rough intent into a draft, rewrite, report, email, or polished written output.",
        instructions: writingDraftEnMarkdown.trim(),
        triggers: [
          "write",
          "draft",
          "rewrite",
          "email",
          "post",
          "article",
          "copy",
          "document",
        ],
      },
    },
  },
  {
    id: "planning-structurer",
    version: "1.0.0",
    category: "planning",
    priority: 80,
    activation_tags: ["plan", "roadmap", "milestone", "organization"],
    execution_contract: {
      preferred_tools: ["create_artifact", "set_reminder", "recall"],
      durable_output_hints: ["artifact", "reminder"],
      output_modes: ["chat", "artifact", "reminder"],
      required_mcp_servers: [],
      template_ids: ["planning-structurer"],
    },
    locales: {
      ja: {
        name: "計画ストラクチャ",
        description:
          "目標、制約、マイルストーン、次の一手を整理して実行可能な形にする。",
        instructions: planningStructurerJaMarkdown.trim(),
        triggers: [
          "計画",
          "プラン",
          "ロードマップ",
          "マイルストーン",
          "段取り",
          "整理",
          "次の一手",
          "進め方",
        ],
      },
      en: {
        name: "Planning Structurer",
        description:
          "Clarify goals, scope, milestones, and next steps for a project or task.",
        instructions: planningStructurerEnMarkdown.trim(),
        triggers: [
          "plan",
          "roadmap",
          "milestone",
          "schedule",
          "break down",
          "organize",
          "next steps",
        ],
      },
    },
  },
  {
    id: "slides-author",
    version: "1.0.0",
    category: "slides",
    priority: 95,
    activation_tags: ["slides", "presentation", "deck", "narrative"],
    execution_contract: {
      preferred_tools: ["create_artifact", "toolbox"],
      durable_output_hints: ["artifact", "workspace_file"],
      output_modes: ["chat", "artifact", "workspace_file"],
      required_mcp_servers: [],
      template_ids: ["slides-outline", "speaker-notes"],
    },
    locales: {
      ja: {
        name: "スライド作成",
        description:
          "プレゼン資料の構成、各スライドの内容、話す流れを組み立てる。",
        instructions: slidesAuthorJaMarkdown.trim(),
        triggers: [
          "スライド",
          "資料",
          "プレゼン",
          "発表",
          "デッキ",
          "PPTX",
          "パワポ",
        ],
      },
      en: {
        name: "Slides Author",
        description:
          "Design slide decks, presentation structures, and speaking outlines.",
        instructions: slidesAuthorEnMarkdown.trim(),
        triggers: [
          "slides",
          "slide deck",
          "presentation",
          "pptx",
          "powerpoint",
          "keynote",
        ],
      },
    },
  },
  {
    id: "repo-app-operator",
    version: "1.0.0",
    category: "software",
    priority: 110,
    activation_tags: ["repo", "software", "deploy", "app", "automation"],
    execution_contract: {
      preferred_tools: [
        "store_search",
        "toolbox",
        "create_artifact",
      ],
      durable_output_hints: ["repo", "app", "artifact"],
      output_modes: ["chat", "repo", "app", "artifact"],
      required_mcp_servers: [],
      template_ids: ["repo-app-bootstrap", "api-worker"],
    },
    locales: {
      ja: {
        name: "リポジトリ/アプリ運用",
        description:
          "ソフトウェア資産を repo と app として取得・作成・変更・公開する。",
        instructions: repoAppOperatorJaMarkdown.trim(),
        triggers: [
          "リポジトリ",
          "repo",
          "API",
          "アプリ",
          "デプロイ",
          "worker",
          "ツール",
          "自動化",
          "サービス",
          "エンドポイント",
        ],
      },
      en: {
        name: "Repo App Operator",
        description:
          "Acquire, create, modify, and deploy software assets as repos and apps on Takos.",
        instructions: repoAppOperatorEnMarkdown.trim(),
        triggers: [
          "repo",
          "repository",
          "deploy",
          "app",
          "api",
          "worker",
          "tool",
          "automation",
          "service",
          "endpoint",
        ],
      },
    },
  },
];

export const CATEGORY_LABELS: Record<
  ManagedSkillCategory | "custom",
  { label: string; description: string }
> = {
  research: {
    label: "Research",
    description: "Investigate topics, gather evidence, and summarize findings.",
  },
  writing: {
    label: "Writing",
    description: "Draft, rewrite, and polish written content.",
  },
  planning: {
    label: "Planning",
    description: "Organize goals, milestones, and next steps.",
  },
  slides: {
    label: "Slides",
    description: "Design slide decks and presentation structures.",
  },
  software: {
    label: "Software",
    description: "Build, deploy, and manage software assets.",
  },
  custom: { label: "Custom", description: "Space custom skills." },
};

export function getCategoryLabel(
  cat: ManagedSkillCategory | "custom",
): { label: string; description: string } {
  return CATEGORY_LABELS[cat] ?? CATEGORY_LABELS.custom;
}

const JAPANESE_TEXT_RE = /[\u3040-\u30ff\u3400-\u9fff]/;
export function resolveSkillLocale(input?: {
  preferredLocale?: string | null;
  acceptLanguage?: string | null;
  textSamples?: string[];
}): SkillLocale {
  if (isSkillLocale(input?.preferredLocale)) {
    return input.preferredLocale;
  }

  const normalizedAcceptLanguage = String(input?.acceptLanguage || "")
    .toLowerCase();
  if (normalizedAcceptLanguage.startsWith("ja")) {
    return "ja";
  }
  if (normalizedAcceptLanguage.startsWith("en")) {
    return "en";
  }

  const combinedSamples = (input?.textSamples ?? []).join("\n");
  if (JAPANESE_TEXT_RE.test(combinedSamples)) {
    return "ja";
  }

  return "en";
}

function cloneExecutionContract(
  contract: SkillExecutionContract,
): SkillExecutionContract {
  return {
    preferred_tools: [...contract.preferred_tools],
    durable_output_hints: [...contract.durable_output_hints],
    output_modes: [...contract.output_modes],
    required_mcp_servers: [...contract.required_mcp_servers],
    template_ids: [...contract.template_ids],
  };
}

export function localizeManagedSkill(
  skill: ManagedSkillDefinition,
  locale: SkillLocale,
): LocalizedManagedSkill {
  const content = skill.locales[locale];
  return {
    id: skill.id,
    version: skill.version,
    locale,
    category: skill.category,
    priority: skill.priority,
    activation_tags: [...skill.activation_tags],
    execution_contract: cloneExecutionContract(skill.execution_contract),
    name: content.name,
    description: content.description,
    instructions: content.instructions,
    triggers: [...content.triggers],
  };
}

export function listManagedSkillDefinitions(): ManagedSkillDefinition[] {
  return MANAGED_SKILLS.map((skill) => ({
    ...skill,
    activation_tags: [...skill.activation_tags],
    execution_contract: cloneExecutionContract(skill.execution_contract),
    locales: {
      ja: {
        ...skill.locales.ja,
        triggers: [...skill.locales.ja.triggers],
      },
      en: {
        ...skill.locales.en,
        triggers: [...skill.locales.en.triggers],
      },
    },
  }));
}

export function listLocalizedManagedSkills(
  locale: SkillLocale,
): LocalizedManagedSkill[] {
  return MANAGED_SKILLS.map((skill) => localizeManagedSkill(skill, locale));
}

export function getManagedSkillById(
  skillId: string,
  locale: SkillLocale,
): LocalizedManagedSkill | null {
  const skill = MANAGED_SKILLS.find((entry) => entry.id === skillId);
  if (!skill) {
    return null;
  }

  return localizeManagedSkill(skill, locale);
}
