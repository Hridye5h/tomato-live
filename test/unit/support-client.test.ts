import { expect, test } from 'vitest';
import { createSupportAgent } from '../../src/modules/support/client.js';
import { testConfig } from '../env.js';

/** Where a request would go, and with which credentials. */
async function firstRequest(keys: object) {
  const agent = createSupportAgent({ ...testConfig, ...keys })!;
  let sent: { url: string; headers: Headers } | undefined;
  const client = agent.client.withOptions({
    maxRetries: 0,
    fetch: (url, init) => {
      sent = { url: url instanceof Request ? url.url : url.toString(), headers: new Headers(init?.headers) };
      return Promise.resolve(Response.json({ type: 'error', error: { type: 'api_error', message: 'stop here' } }, { status: 500 }));
    },
  });
  await client.messages.create({ model: agent.model, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }).catch(() => {});
  return { url: sent!.url, credentials: [sent!.headers.get('x-api-key'), sent!.headers.get('authorization')].filter((value) => value !== null) };
}

test('an Anthropic key goes to Anthropic, and is preferred', async () => {
  const sent = await firstRequest({ ANTHROPIC_API_KEY: 'a-key', OPENROUTER_API_KEY: 'o-key' });
  expect(sent).toEqual({ url: 'https://api.anthropic.com/v1/messages', credentials: [expect.stringMatching(/^(Bearer )?a-key$/)] });
});

test('an OpenRouter key goes to OpenRouter only', async () => {
  const sent = await firstRequest({ OPENROUTER_API_KEY: 'o-key' });
  expect(sent).toEqual({ url: 'https://openrouter.ai/api/v1/messages', credentials: ['Bearer o-key'] });
});

test('without a key there is no model', () => {
  expect(createSupportAgent(testConfig)).toBeNull();
});
