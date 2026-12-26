import Anthropic from '@anthropic-ai/sdk';
import type { Config } from '../../config.js';
import type { SupportAgent } from './agent.js';

const ANTHROPIC_URL = 'https://api.anthropic.com';
/** OpenRouter offers the same Messages API, but names models differently, such as `anthropic/claude-opus-5.6`. */
const OPENROUTER_URL = 'https://openrouter.ai/api';

/** Claude, directly or through OpenRouter. Null without a key: support then answers from templates. */
export function createSupportAgent(config: Config): SupportAgent | null {
  const model = config.SUPPORT_MODEL;
  // Address and both credentials are always given, because the SDK fills gaps from the environment.
  if (config.ANTHROPIC_API_KEY) {
    const client = new Anthropic({ apiKey: config.ANTHROPIC_API_KEY, authToken: null, baseURL: ANTHROPIC_URL, maxRetries: 1 });
    return { client, model };
  }
  if (config.OPENROUTER_API_KEY) {
    const client = new Anthropic({ apiKey: null, authToken: config.OPENROUTER_API_KEY, baseURL: OPENROUTER_URL, maxRetries: 1 });
    return { client, model };
  }
  return null;
}
