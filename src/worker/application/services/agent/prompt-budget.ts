/**
 * Token estimation for conversation-history budgeting.
 */
import { logWarn } from "../../../shared/utils/logger.ts";

/** CJK Unicode ranges for accurate token estimation */
const CJK_REGEX = /[　-鿿豈-﫿︰-﹏]/g;
const WORD_BOUNDARY_REGEX = /[\s,.;:!?()\[\]{}"'`\-/\\|<>+=*&^%$#@~]+/;

/**
 * Estimate token count for a text string.
 * More accurate than simple char/4 division:
 * - Splits on word/punctuation boundaries
 * - Counts CJK characters individually (each is typically 1-2 tokens)
 */
export function estimateTokens(text: string | null | undefined): number {
  if (!text) return 0;

  // Count CJK characters (each is roughly 1 token)
  const cjkMatches = text.match(CJK_REGEX);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;

  // Remove CJK characters and count remaining words
  const nonCjk = text.replace(CJK_REGEX, " ");
  const words = nonCjk.split(WORD_BOUNDARY_REGEX).filter((w) => w.length > 0);

  // Each word is roughly 1.3 tokens on average (subword tokenization)
  const wordTokens = Math.ceil(words.length * 1.3);

  return cjkCount + wordTokens;
}

/** Max input token limits per model (used to dynamically size conversation history) */
export const MODEL_TOKEN_LIMITS: Readonly<Record<string, number>> = {
  "gpt-5.5": 128_000,
  "takoserver-text": 24_000,
  "deepseek/chat": 128_000,
  "zai/glm": 128_000,
  "gemini/chat": 128_000,
};

const DEFAULT_TOKEN_LIMIT = 32_768;

/** Reserved tokens: system prompt + tool definitions + completion + safety margin */
const RESERVED_TOKENS = 16_000;

export function getModelTokenLimit(model: string): number {
  return MODEL_TOKEN_LIMITS[model] ?? DEFAULT_TOKEN_LIMIT;
}

/**
 * Resolve the token budget available for conversation history.
 * `envOverrides` is a JSON string like `{"gpt-5.5":200000}` from env var MODEL_CONTEXT_WINDOWS.
 */
export function resolveHistoryTokenBudget(
  model: string,
  envOverrides?: string | null,
): number {
  let limit = MODEL_TOKEN_LIMITS[model] ?? DEFAULT_TOKEN_LIMIT;
  if (envOverrides) {
    try {
      const overrides = JSON.parse(envOverrides) as Record<string, unknown>;
      const val = overrides[model];
      if (typeof val === "number" && val > 0) limit = val;
    } catch (error) {
      logWarn("Invalid MODEL_CONTEXT_WINDOWS ignored", {
        module: "services/agent/model-catalog",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return Math.max(limit - RESERVED_TOKENS, 4_000);
}
