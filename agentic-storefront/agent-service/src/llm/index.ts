import type { Config } from "../config.ts";
import { AnthropicProvider } from "./anthropic.ts";
import { OpenAICompatibleProvider } from "./openai-compatible.ts";
import { OpenAIProvider } from "./openai.ts";
import type { LlmProvider } from "./types.ts";

type ProviderChoice = Pick<Config, "provider" | "model">;

export function createProvider(cfg: Config, choice: ProviderChoice = cfg): LlmProvider {
  const selected = { ...cfg, ...choice };
  switch (selected.provider) {
    case "openai":
      return new OpenAIProvider(selected);
    case "openai-compatible":
      return new OpenAICompatibleProvider(selected);
    default:
      return new AnthropicProvider(selected);
  }
}
