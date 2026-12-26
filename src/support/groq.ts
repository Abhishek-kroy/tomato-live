// Groq: the second AI provider, used when Gemini is down, slow or out of free quota.
// Groq speaks the OpenAI chat-completions format (https://console.groq.com/docs/openai), so this is
// plain fetch: send messages + tools, run the tool calls the model asks for, send results back.
import { config } from '../config.js';
import { KeyPool } from './keypool.js';
import { TOOL_DECLARATIONS } from './tools.js';
import { errorStatus, isRetryable, MAX_TOOL_ROUNDS, SYSTEM_PROMPT, type AiAnswer, type ToolRunner } from './llm.js';
import { moduleLogger } from '../logger.js';

const log = moduleLogger('groq');

export const groqKeyPool = new KeyPool(config.GROQ_API_KEYS, {
  rpm: config.GROQ_RPM_PER_KEY,
  cooldownSec: config.GEMINI_COOLDOWN_SEC,
  breakerFailures: config.GEMINI_BREAKER_FAILURES,
});

// The same tools as Gemini, in OpenAI's shape.
const TOOLS = TOOL_DECLARATIONS.map((t) => ({
  type: 'function' as const,
  function: { name: t.name, description: t.description, parameters: t.parametersJsonSchema },
}));

type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
type Message =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

class GroqError extends Error {
  constructor(readonly status: number, message: string, readonly retryAfterSec?: number) {
    super(message);
  }
}

async function chat(key: string, messages: Message[], toolChoice: 'required' | 'auto') {
  const res = await fetch(`${config.GROQ_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: config.GROQ_MODEL, messages, tools: TOOLS, tool_choice: toolChoice, temperature: 0 }),
    signal: AbortSignal.timeout(config.GROQ_TIMEOUT_MS),
  });
  if (!res.ok) {
    const retryAfter = Number(res.headers.get('retry-after')) || undefined;
    throw new GroqError(res.status, (await res.text()).slice(0, 300), retryAfter);
  }
  const body = (await res.json()) as { choices: Array<{ message: { content: string | null; tool_calls?: ToolCall[] } }> };
  return body.choices[0].message;
}

/** Runs the tool loop with one key. Throws on API errors. */
async function runWithKey(key: string, question: string, runTool: ToolRunner): Promise<{ text: string; toolCalls: string[] }> {
  const messages: Message[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: question },
  ];
  const toolCalls: string[] = [];
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    // First round: "required" forces a tool call, so the model reads real data before it answers.
    const msg = await chat(key, messages, round === 0 ? 'required' : 'auto');
    const calls = msg.tool_calls ?? [];
    if (!calls.length) return { text: (msg.content ?? '').trim(), toolCalls };

    messages.push({ role: 'assistant', content: msg.content, tool_calls: calls });
    for (const call of calls) {
      toolCalls.push(call.function.name);
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.function.arguments || '{}');
      } catch {
        // Malformed arguments: the tool gets none and returns its "not found" result.
      }
      const output = await runTool(call.function.name, args);
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(output) });
    }
  }
  throw new Error('Too many tool rounds');
}

/** Tries healthy Groq keys in turn. Returns null when none is configured or all failed. */
export async function askGroq(question: string, runTool: ToolRunner): Promise<AiAnswer | null> {
  if (!groqKeyPool.size || !config.GROQ_MODEL) {
    log.debug('groq not configured');
    return null;
  }
  const tried = new Set<string>();
  for (let attempt = 0; attempt < groqKeyPool.size; attempt++) {
    const key = groqKeyPool.pick(Date.now(), tried);
    if (!key) {
      log.warn({ tried: tried.size, keys: groqKeyPool.size }, 'no groq key available (all cooling down or out of tokens)');
      return null;
    }
    tried.add(key);
    const started = Date.now();
    try {
      const out = await runWithKey(key, question, runTool);
      groqKeyPool.success(key);
      log.debug({ ms: Date.now() - started, tool_calls: out.toolCalls }, 'groq answered');
      if (!out.text) return null;
      return { provider: 'groq', ...out };
    } catch (err) {
      const status = errorStatus(err);
      log.warn({ attempt: tried.size, status, retryable: isRetryable(err), model: config.GROQ_MODEL, ms: Date.now() - started, error: String((err as Error).message ?? err).slice(0, 300) }, 'groq call failed');
      groqKeyPool.failure(key, status === 429, Date.now(), (err as GroqError).retryAfterSec);
      if (!isRetryable(err)) return null;
    }
  }
  return null;
}
