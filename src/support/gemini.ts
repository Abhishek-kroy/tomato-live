// Gemini function-calling loop with key failover.
// On a retryable error (429, 5xx, timeout) the same request moves to the next healthy key.
import { GoogleGenAI, ThinkingLevel, type Content } from '@google/genai';
import { config } from '../config.js';
import { KeyPool } from './keypool.js';
import { TOOL_DECLARATIONS } from './tools.js';
import { moduleLogger } from '../logger.js';

const log = moduleLogger('gemini');

const MAX_TOOL_ROUNDS = 4;

export const SYSTEM_PROMPT = `You are Tomato's delivery support assistant.
Rules:
- Answer ONLY from the results of the tools you call. Call tools before answering any question about an order.
- Never guess or invent an order status, rider location, ETA or delay reason. If a tool returns an error or no data, say you could not find it.
- Quote the status exactly as the tool returns it, in plain words.
- Keep answers to 1-3 short sentences, friendly, no markdown.`;

export const keyPool = new KeyPool(config.GEMINI_API_KEYS, {
  rpm: config.GEMINI_RPM_PER_KEY,
  cooldownSec: config.GEMINI_COOLDOWN_SEC,
  breakerFailures: config.GEMINI_BREAKER_FAILURES,
});

const clients = new Map<string, GoogleGenAI>();
const clientFor = (key: string) => {
  let c = clients.get(key);
  if (!c) {
    c = new GoogleGenAI({ apiKey: key, httpOptions: { timeout: config.GEMINI_TIMEOUT_MS } });
    clients.set(key, c);
  }
  return c;
};

type ToolRunner = (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
export type GeminiAnswer = { text: string; toolCalls: string[]; keyIndexTried: number };

function errorStatus(err: unknown): number | undefined {
  const s = (err as { status?: unknown }).status;
  return typeof s === 'number' ? s : undefined;
}

function isRetryable(err: unknown): boolean {
  const s = errorStatus(err);
  if (s === undefined) return true; // network error or timeout
  return s === 429 || s >= 500;
}

/** Runs the tool loop with one key. Throws on API errors. */
async function runWithKey(key: string, question: string, runTool: ToolRunner): Promise<{ text: string; toolCalls: string[] }> {
  const ai = clientFor(key);
  const contents: Content[] = [{ role: 'user', parts: [{ text: question }] }];
  const toolCalls: string[] = [];
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const res = await ai.models.generateContent({
      model: config.GEMINI_MODEL,
      contents,
      config: {
        systemInstruction: SYSTEM_PROMPT,
        tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
        temperature: 0,
        thinkingConfig: { thinkingLevel: ThinkingLevel[config.GEMINI_THINKING_LEVEL] },
      },
    });
    const calls = res.functionCalls ?? [];
    if (!calls.length) return { text: (res.text ?? '').trim(), toolCalls };

    contents.push({ role: 'model', parts: res.candidates?.[0]?.content?.parts ?? [] });
    const parts = [];
    for (const call of calls) {
      toolCalls.push(call.name ?? 'unknown');
      const output = await runTool(call.name ?? '', (call.args ?? {}) as Record<string, unknown>);
      parts.push({ functionResponse: { id: call.id, name: call.name, response: { output } } });
    }
    contents.push({ role: 'user', parts });
  }
  throw new Error('Too many tool rounds');
}

/** Tries healthy keys in turn. Returns null when no key is configured or all failed (caller falls back). */
export async function askGemini(question: string, runTool: ToolRunner): Promise<GeminiAnswer | null> {
  if (!keyPool.size || !config.GEMINI_MODEL) {
    log.debug('gemini not configured, using fallback');
    return null;
  }
  const tried = new Set<string>();
  for (let attempt = 0; attempt < keyPool.size; attempt++) {
    const key = keyPool.pick(Date.now(), tried);
    if (!key) {
      log.warn({ tried: tried.size, keys: keyPool.size }, 'no gemini key available (all cooling down or out of tokens)');
      return null;
    }
    tried.add(key);
    try {
      const out = await runWithKey(key, question, runTool);
      keyPool.success(key);
      if (!out.text) return null;
      return { ...out, keyIndexTried: tried.size };
    } catch (err) {
      // Log why the call failed (status and message only, never the key) so a bad key or model shows up in the logs.
      const status = errorStatus(err);
      log.warn({ attempt: tried.size, status, retryable: isRetryable(err), model: config.GEMINI_MODEL, error: String((err as Error).message ?? err).slice(0, 300) }, 'gemini call failed');
      keyPool.failure(key, status === 429);
      if (!isRetryable(err)) return null;
    }
  }
  return null;
}
