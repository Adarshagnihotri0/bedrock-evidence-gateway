/**
 * Memory recall: inject relevant stored knowledge into an agent's request.
 *
 * This closes the loop: knowledge extracted from past sessions is retrieved for the
 * latest user message and appended to the system prompt, so the agent gets memory without
 * any client change. Recall is strictly best-effort: it has a time budget, and any failure
 * or timeout sends the request on unchanged. A memory outage must never block the agent.
 *
 * Memory is appended after the existing system prompt (not prepended) so the cached
 * prompt prefix stays stable between requests.
 */

import type { RetrievalOptions, RetrievedKnowledge } from '../retrieval/types';

export type JsonObject = Record<string, unknown>;

export interface Recaller {
  retrieve(query: string, options?: RetrievalOptions): Promise<RetrievedKnowledge[]>;
}

export interface RecallOptions {
  /** Maximum time to wait for retrieval before sending the request without memory. */
  timeoutMs: number;
  limit: number;
  minScore?: number;
  repository?: string;
  onError?: (error: unknown) => void;
}

export interface RecallResult {
  body: JsonObject;
  recalled: number;
  /** Why no memory was added, when none was. */
  skipped?: 'no-query' | 'no-results' | 'timeout' | 'error';
}

const MAX_QUERY_CHARS = 2000;

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Array<{ type?: string; text?: unknown }>)
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('\n');
}

/** Text of the most recent user turn (Anthropic or OpenAI message shapes). */
export function latestUserText(body: JsonObject): string {
  const messages = Array.isArray(body['messages']) ? (body['messages'] as JsonObject[]) : [];
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.['role'] !== 'user') continue;
    const text = textOf(messages[index]['content']).trim();
    if (text) return text.slice(-MAX_QUERY_CHARS);
  }
  return '';
}

/** Render recalled facts as a compact, clearly-labelled system section. */
export function formatMemory(items: RetrievedKnowledge[]): string {
  const lines = items.map((item) => {
    const seen = item.provenance.lastSeen ? ` (last seen ${item.provenance.lastSeen.toISOString().slice(0, 10)})` : '';
    return `- ${item.subject} ${item.predicate.replace(/_/g, ' ')} ${item.object}${seen}`;
  });
  return [
    '<project_memory>',
    'Facts recorded from earlier sessions in this project. They may be outdated; prefer what you observe now.',
    ...lines,
    '</project_memory>',
  ].join('\n');
}

/** Add a memory section to an Anthropic Messages request. */
export function appendAnthropicSystem(body: JsonObject, text: string): JsonObject {
  const system = body['system'];
  if (Array.isArray(system)) return { ...body, system: [...(system as unknown[]), { type: 'text', text }] };
  if (typeof system === 'string' && system) return { ...body, system: `${system}\n\n${text}` };
  return { ...body, system: text };
}

/** Add a memory section to an OpenAI Chat Completions request, after any leading system messages. */
export function appendOpenAISystem(body: JsonObject, text: string): JsonObject {
  const messages = Array.isArray(body['messages']) ? [...(body['messages'] as JsonObject[])] : [];
  let insertAt = 0;
  while (insertAt < messages.length && messages[insertAt]?.['role'] === 'system') insertAt++;
  messages.splice(insertAt, 0, { role: 'system', content: text });
  return { ...body, messages };
}

class RecallTimeout extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new RecallTimeout()), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Retrieve memory for the request and return an augmented copy. Never throws. */
export async function recall(
  body: JsonObject,
  format: 'anthropic' | 'openai',
  recaller: Recaller,
  options: RecallOptions,
): Promise<RecallResult> {
  const query = latestUserText(body);
  if (!query) return { body, recalled: 0, skipped: 'no-query' };

  let items: RetrievedKnowledge[];
  try {
    items = await withTimeout(
      recaller.retrieve(query, { limit: options.limit, minScore: options.minScore, repository: options.repository }),
      options.timeoutMs,
    );
  } catch (error) {
    if (!(error instanceof RecallTimeout)) options.onError?.(error);
    return { body, recalled: 0, skipped: error instanceof RecallTimeout ? 'timeout' : 'error' };
  }
  if (items.length === 0) return { body, recalled: 0, skipped: 'no-results' };

  const section = formatMemory(items);
  const augmented = format === 'anthropic' ? appendAnthropicSystem(body, section) : appendOpenAISystem(body, section);
  return { body: augmented, recalled: items.length };
}

/** Recall settings from the environment; null when MEMORY_RECALL is not enabled. */
export function recallOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): RecallOptions | null {
  if (env.MEMORY_RECALL !== 'true') return null;
  const number = (value: string | undefined, fallback: number): number => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  return {
    timeoutMs: number(env.MEMORY_RECALL_TIMEOUT_MS, 400),
    limit: Math.floor(number(env.MEMORY_RECALL_LIMIT, 8)),
    minScore: env.MEMORY_RECALL_MIN_SCORE ? Number(env.MEMORY_RECALL_MIN_SCORE) : 0.75,
    repository: env.MEMORY_REPOSITORY || undefined,
  };
}
