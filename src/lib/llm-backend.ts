import type { LLMBackend, Settings } from './settings.js';

/**
 * Which LLM backend a call would use. An explicit override (the settings
 * test endpoint) beats TOKENTRAIL_LLM_BACKEND, which beats settings.json.
 * `auto` never probes the network: OpenRouter when a key is set, else none.
 * Shared by lib/llm.ts and lib/network.ts.
 */
export function resolveLlmBackend(
  settings: Settings,
  env: NodeJS.ProcessEnv = process.env,
  override?: LLMBackend
): 'openrouter' | 'ollama' | 'none' {
  const choice = override ?? (env.TOKENTRAIL_LLM_BACKEND as LLMBackend | undefined) ?? settings.llm.backend;
  if (choice === 'openrouter' || choice === 'ollama') return choice;
  if (choice === 'none') return 'none';
  return env.OPENROUTER_API_KEY || settings.llm.openrouter.apiKey ? 'openrouter' : 'none';
}
