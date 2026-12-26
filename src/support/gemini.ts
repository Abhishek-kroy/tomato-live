// Gemini function-calling loop with key failover.
// On a retryable error (429, 5xx, timeout) the same request moves to the next healthy key;
// when every key fails, the support service moves on to the next provider (Groq).
import { FunctionCallingConfigMode, GoogleGenAI, ThinkingLevel, type Content } from '@google/genai';
import { config } from '../config.js';
import { KeyPool } from './keypool.js';
import { TOOL_DECLARATIONS } from './tools.js';
import { errorStatus, isRetryable, MAX_TOOL_ROUNDS, SYSTEM_PROMPT, type AiAnswer, type ToolRunner } from './llm.js';
import { moduleLogger } from '../logger.js';

const log = moduleLogger('gemini');

export const keyPool = new KeyPool(config.GEMINI_API_KEYS, {
  rpm: config.GEMINI_RPM_PER_KEY,
  cooldownSec: config.GEMINI_COOLDOWN_SEC,
  breakerFailures: config.GEMINI_BREAKER_FAILURES,
});

const clients = new Map<string, GoogleGenAI>();
const clientFor = (key: string) => {
  let c = clients.get(key);
  if (!c) {
    c = new GoogleGenAI({
      apiKey: key,
      // attempts: 1 turns off the SDK's own retries (5 by default), so one slow call can't stack up
      // several timeouts; our key pool and the provider chain decide what to retry.
      httpOptions: { timeout: config.GEMINI_TIMEOUT_MS, retryOptions: { attempts: 1 } },
    });
    clients.set(key, c);
  }
  return c;
};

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
        // First round: ANY forces a tool call, so the model can never answer before reading real data.
        toolConfig: { functionCallingConfig: { mode: round === 0 ? FunctionCallingConfigMode.ANY : FunctionCallingConfigMode.AUTO } },
        temperature: 0,
        // Unset = the model's own default (minimal for Flash-Lite, medium for Flash).
        ...(config.GEMINI_THINKING_LEVEL ? { thinkingConfig: { thinkingLevel: ThinkingLevel[config.GEMINI_THINKING_LEVEL] } } : {}),
      },
    });
    const calls = res.functionCalls ?? [];
    if (!calls.length) return { text: (res.text ?? '').trim(), toolCalls };

    // Send the model's own parts back unchanged: Gemini 3 needs its thought signatures in the history.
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

/** Tries healthy keys in turn. Returns null when no key is configured or all failed (caller tries the next provider). */
export async function askGemini(question: string, runTool: ToolRunner): Promise<AiAnswer | null> {
  if (!keyPool.size || !config.GEMINI_MODEL) {
    log.debug('gemini not configured');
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
    const started = Date.now();
    try {
      const out = await runWithKey(key, question, runTool);
      keyPool.success(key);
      log.debug({ ms: Date.now() - started, tool_calls: out.toolCalls }, 'gemini answered');
      if (!out.text) return null;
      return { provider: 'gemini', ...out };
    } catch (err) {
      // Log why the call failed (status and message only, never the key) so a bad key or model shows up in the logs.
      const status = errorStatus(err);
      log.warn({ attempt: tried.size, status, retryable: isRetryable(err), model: config.GEMINI_MODEL, ms: Date.now() - started, error: String((err as Error).message ?? err).slice(0, 300) }, 'gemini call failed');
      keyPool.failure(key, status === 429);
      if (!isRetryable(err)) return null;
    }
  }
  return null;
}
