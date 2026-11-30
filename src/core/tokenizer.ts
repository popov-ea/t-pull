import type { TokenAccuracy, TokenProfile } from "./types.js";
import { tokenProfileOption } from "./types.js";

export interface TokenCounter {
  readonly profile: TokenProfile;
  readonly tokenizer: string;
  readonly accuracy: TokenAccuracy;
  count(text: string): number;
}

function countGeneric(text: string): number {
  if (!text) return 0;

  let ascii = 0;
  let nonAscii = 0;
  for (const char of text) {
    if ((char.codePointAt(0) ?? 0) <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }

  return Math.ceil(ascii / 4 + nonAscii / 2.5);
}

export async function createTokenCounter(profile: TokenProfile): Promise<TokenCounter> {
  const option = tokenProfileOption(profile);

  switch (profile) {
    case "o200k": {
      const { countTokens } = await import("gpt-tokenizer");
      return {
        profile,
        tokenizer: option.tokenizer,
        accuracy: option.accuracy,
        count: countTokens,
      };
    }
    case "cl100k":
    case "claude":
    case "gemini": {
      const { countTokens } = await import("gpt-tokenizer/encoding/cl100k_base");
      return {
        profile,
        tokenizer: option.tokenizer,
        accuracy: option.accuracy,
        count: countTokens,
      };
    }
    case "generic":
      return {
        profile,
        tokenizer: option.tokenizer,
        accuracy: option.accuracy,
        count: countGeneric,
      };
  }
}

export function effectiveBudget(budget: number, safetyMargin: number): number {
  const margin = Math.min(50, Math.max(0, safetyMargin));
  return Math.max(1, Math.floor(budget * (1 - margin / 100)));
}
