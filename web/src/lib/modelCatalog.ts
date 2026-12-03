export type ModelSelectOption = {
  id: string;
  label: string;
  description?: string;
  source?: "models_api" | "gateway" | "fallback";
  disabled?: boolean;
};

type ModelCatalogEntry = string | {
  id: string;
  name?: string;
  description?: string;
  source?: ModelSelectOption["source"];
  disabled?: boolean;
};

export function toModelSelectOption(
  entry: ModelCatalogEntry,
): ModelSelectOption {
  if (typeof entry === "string") {
    return { id: entry, label: entry };
  }
  return {
    id: entry.id,
    label: entry.name || entry.id,
    description: entry.description,
    source: entry.source,
    disabled: entry.disabled,
  };
}

const OPENAI_COMPATIBLE_MODEL_OPTIONS: ReadonlyArray<ModelSelectOption> = [
  {
    id: "gpt-5.5",
    label: "GPT-5.5",
    description: "Direct OpenAI-compatible default",
  },
  {
    id: "takoserver-text",
    label: "Takosumi Default",
    description: "Operator-selected gateway model",
  },
  {
    id: "deepseek/chat",
    label: "DeepSeek Chat",
    description: "Gateway OpenAI-compatible alias",
  },
  {
    id: "zai/glm",
    label: "Z.AI GLM",
    description: "Gateway OpenAI-compatible alias",
  },
  {
    id: "gemini/chat",
    label: "Gemini Chat",
    description: "Gateway OpenAI-compatible alias",
  },
];

export const DEFAULT_MODEL_ID = OPENAI_COMPATIBLE_MODEL_OPTIONS[0].id;

export const FALLBACK_MODELS: ReadonlyArray<ModelSelectOption> =
  OPENAI_COMPATIBLE_MODEL_OPTIONS;

export const MODEL_OPTIONS: ReadonlyArray<ModelSelectOption> =
  OPENAI_COMPATIBLE_MODEL_OPTIONS;

export function getModelLabel(modelId: string): string {
  return MODEL_OPTIONS.find((m) => m.id === modelId)?.label ?? modelId;
}
