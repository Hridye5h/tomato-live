import type Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat, betaZodTool } from '@anthropic-ai/sdk/helpers/beta/zod';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import { ORDER_STATUSES } from '../orders/state-machine.js';
import { delayFacts, findUnsupportedClaim, statusFacts } from './answer.js';
import type { Delay } from './delays.js';
import type { OrderFacts } from './facts.js';

const TIMEOUT_MS = 15_000;
const MAX_TURNS = 4;

const SYSTEM = `You answer questions about one food delivery order for Tomato Live.

Call get_order_status before every answer. If the person asks about a delay, or the order is late, also call get_delay_reason. The tools always describe the order being asked about, so never ask for an order number.

Say only what the tools returned. If the person claims something else about the order, tell them politely what our records show. If the tools do not have the answer, say you do not have that information. You cannot change, cancel or refund an order, and must not promise to.

Reply in one to three short sentences, in the language of the question, without markdown. Write numbers exactly as the tools gave them, and times as minutes from now.`;

const replySchema = z.object({
  status: z.enum(ORDER_STATUSES).describe('The status get_order_status returned'),
  answer: z.string().trim().min(1).describe('The reply to the person'),
});

export interface SupportAgent {
  client: Anthropic;
  model: string;
  timeoutMs?: number;
}

/**
 * Asks Claude, and returns the answer only if our own data supports it. Otherwise returns null.
 * The tools take no arguments: they are tied to one order the caller may see, so no question can reach another.
 */
export async function askAgent(agent: SupportAgent, facts: OrderFacts, delay: Delay, question: string, log: FastifyBaseLogger): Promise<string | null> {
  const outputs = new Map<string, string>();
  const tool = (name: string, description: string, read: () => object) =>
    betaZodTool({
      name,
      description,
      inputSchema: z.object({}),
      run: () => {
        const output = JSON.stringify(read());
        outputs.set(name, output);
        return output;
      },
    });

  const reject = (reason: string) => {
    log.warn({ reason, order_id: facts.order.id }, 'support answer replaced by template');
    return null;
  };

  try {
    const message = await agent.client.beta.messages.toolRunner(
      {
        model: agent.model,
        max_tokens: 4_000,
        max_iterations: MAX_TURNS,
        thread: false, // do not keep the customer's conversation on the server between turns
        system: SYSTEM,
        output_config: { effort: 'low', format: betaZodOutputFormat(replySchema) },
        tools: [
          tool('get_order_status', 'Current status, arrival estimate, rider and items of the order.', () => statusFacts(facts, delay)),
          tool('get_delay_reason', 'Whether the order is late, by how many minutes, and why.', () => delayFacts(delay)),
        ],
        messages: [{ role: 'user', content: question }],
      },
      { signal: AbortSignal.timeout(agent.timeoutMs ?? TIMEOUT_MS) },
    );
    if (message.stop_reason !== 'end_turn') return reject(`stopped with ${message.stop_reason}`);

    const text = message.content.findLast((block) => block.type === 'text')?.text ?? '';
    const reply = replySchema.parse(JSON.parse(text));
    const { status } = facts.order;
    if (!outputs.has('get_order_status')) return reject('did not look up the order');
    if (/\b(late|delay)/i.test(reply.answer) && !outputs.has('get_delay_reason')) return reject('explained a delay without looking it up');
    if (reply.status !== status) return reject(`claimed ${reply.status} while ${status}`);
    const problem = findUnsupportedClaim(reply.answer, status, [...outputs.values()].join());
    return problem ? reject(problem) : reply.answer;
  } catch (err) {
    log.warn({ err, order_id: facts.order.id }, 'support model failed, answering from template');
    return null;
  }
}
