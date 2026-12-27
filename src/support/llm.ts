// What every AI provider (Gemini, Groq) shares: the prompt, the answer shape and the retry rule.
// The support service tries providers in order and falls back to a template built from real data.

export const SYSTEM_PROMPT = `You are Tomato's delivery support assistant.
Rules:
- Answer ONLY from the results of the tools you call. Call tools before answering any question about an order.
- Never guess or invent an order status, rider location, ETA or delay reason. If a tool returns an error or no data, say you could not find it.
- Describe the status with the tool's status_meaning, in plain words. Do not promise anything beyond it (e.g. never say "on its way" unless status_meaning says so).
- Give times as minutes from now (eta_minutes). Never give clock times.
- If rider_reachable is false, say we lost contact with the rider and give no arrival time.
- Keep answers to 1-3 short sentences, friendly, no markdown.`;

/** The most model calls one question may take: a tool round, maybe a second, then the answer. */
export const MAX_TOOL_ROUNDS = 4;

export type ToolRunner = (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
export type AiAnswer = { provider: 'gemini' | 'groq'; text: string; toolCalls: string[] };

export function errorStatus(err: unknown): number | undefined {
  const s = (err as { status?: unknown }).status;
  return typeof s === 'number' ? s : undefined;
}

/** 429, 5xx and network errors/timeouts are worth trying on the next key or provider; 4xx are not. */
export function isRetryable(err: unknown): boolean {
  const s = errorStatus(err);
  if (s === undefined) return true;
  return s === 429 || s >= 500;
}
