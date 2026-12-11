import OpenAI from 'openai';
import { isLoopbackUrl, offlineReason, readNetworkInputs } from './network.js';
import { readSettings, type LLMBackend } from './settings.js';
import { resolveLlmBackend } from './llm-backend.js';

export type LLMClient = {
  backend: 'openrouter' | 'ollama';
  model: string;
  client: OpenAI;
};

const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

export function getLLMClient(override?: { backend?: LLMBackend; model?: string }): LLMClient | null {
  const settings = readSettings();
  const backend = resolveLlmBackend(settings, process.env, override?.backend);
  // Offline: OpenRouter is out, and Ollama only when it runs on this Mac.
  const offline = offlineReason(readNetworkInputs()) !== null;

  if (backend === 'openrouter') {
    if (offline) return null;
    const apiKey = process.env.OPENROUTER_API_KEY ?? settings.llm.openrouter.apiKey;
    if (!apiKey) return null;
    const model = override?.model ?? process.env.OPENROUTER_MODEL ?? settings.llm.openrouter.model;
    return {
      backend: 'openrouter',
      model,
      client: new OpenAI({ apiKey, baseURL: OPENROUTER_BASE_URL }),
    };
  }

  if (backend === 'ollama') {
    const baseURL = process.env.OLLAMA_BASE_URL ?? settings.llm.ollama.baseUrl;
    if (offline && !isLoopbackUrl(baseURL)) return null;
    const model = override?.model ?? process.env.OLLAMA_MODEL ?? settings.llm.ollama.model;
    return {
      backend: 'ollama',
      model,
      // Ollama's OpenAI-compatible endpoint ignores apiKey but the SDK
      // requires a non-empty string.
      client: new OpenAI({ apiKey: 'ollama', baseURL }),
    };
  }

  return null;
}

