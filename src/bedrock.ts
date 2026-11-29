import type { Response } from 'express';
import { STATIC_MODEL_ID } from './model';
import { readSse, type SseChunk } from './mantle/sse';
import { AnthropicStreamEncoder, anthropicToOpenAI, cleanOpenAIRequest, openAIToAnthropic, type Json } from './mantle/translate';
import { logger } from './utils/logger';

// ════════════════════════════════════════════════════════════════════════════
// Mantle transport
//
// GLM-5 and other open-weight or third-party models live on the bedrock-mantle
// endpoint, not the classic bedrock-runtime Converse API. Mantle authenticates
// with a Bedrock API key (bearer token / x-api-key), not AWS SigV4 access keys:
// signing with SigV4 fails with `UnrecognizedClientException: The security token
// included in the request is invalid`.
// ════════════════════════════════════════════════════════════════════════════

const MANTLE_REGION = process.env.AWS_REGION ?? 'ap-south-1';
const MANTLE_BASE_URL =
  process.env.ANTHROPIC_BEDROCK_MANTLE_BASE_URL ?? `https://bedrock-mantle.${MANTLE_REGION}.api.aws`;
const MANTLE_API_KEY = process.env.BEDROCK_MANTLE_API_KEY ?? '';
/** Whole-request limit. Long agent turns stream for minutes, so the default is generous. */
const TIMEOUT_MS = Number(process.env.MANTLE_TIMEOUT_MS ?? 300_000);

if (!MANTLE_API_KEY) logger.warn('BEDROCK_MANTLE_API_KEY is not set; Mantle requests will fail with 401/403');

/** Native Claude models (`anthropic.*`) speak the Anthropic Messages API on Mantle; the rest only OpenAI. */
const IS_NATIVE_ANTHROPIC_MODEL = STATIC_MODEL_ID.startsWith('anthropic.');

/** An error from Mantle, carrying its HTTP status so the server can pass it on. */
export class UpstreamError extends Error {
  constructor(readonly status: number, body: string) {
    super(`Mantle error ${status}: ${body}`);
    this.name = 'UpstreamError';
  }
}

type Surface = 'anthropic' | 'openai';

interface Upstream {
  response: globalThis.Response;
  /** Stop the timeout and the disconnect watch. Call once the response has been read. */
  release: () => void;
}

/**
 * POST to Mantle. The request is aborted when `TIMEOUT_MS` passes or when the client goes away
 * (`res` closes before the answer is finished), so an abandoned stream stops costing tokens.
 */
async function post(surface: Surface, payload: Json, res?: Response): Promise<Upstream> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Mantle request timed out after ${TIMEOUT_MS} ms`)), TIMEOUT_MS);
  const onClose = (): void => {
    if (res && !res.writableEnded) controller.abort(new Error('client disconnected'));
  };
  res?.on('close', onClose);
  const release = (): void => {
    clearTimeout(timer);
    res?.off('close', onClose);
  };

  const url = surface === 'anthropic' ? `${MANTLE_BASE_URL}/anthropic/v1/messages` : `${MANTLE_BASE_URL}/v1/chat/completions`;
  const headers: Record<string, string> =
    surface === 'anthropic'
      ? { 'Content-Type': 'application/json', 'x-api-key': MANTLE_API_KEY, 'anthropic-version': '2023-06-01' }
      : { 'Content-Type': 'application/json', Authorization: `Bearer ${MANTLE_API_KEY}` };

  try {
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal });
    if (!response.ok) {
      const body = await response.text().catch(() => '<unreadable error body>');
      logger.error('Mantle error', { status: response.status, surface });
      throw new UpstreamError(response.status, body);
    }
    return { response, release };
  } catch (error) {
    release();
    if (error instanceof UpstreamError) throw error;
    const reason = controller.signal.aborted ? String(controller.signal.reason) : error instanceof Error ? error.message : String(error);
    throw new UpstreamError(controller.signal.aborted ? 504 : 502, `could not reach ${new URL(url).host}: ${reason}`);
  }
}

/** Read a JSON answer and release the request. */
async function postJson(surface: Surface, payload: Json): Promise<Json> {
  const { response, release } = await post(surface, payload);
  try {
    return (await response.json()) as Json;
  } finally {
    release();
  }
}

/** Open a stream, hand its SSE chunks to `consume`, and release the request however it ends. */
async function postStream(
  surface: Surface,
  payload: Json,
  res: Response,
  consume: (chunks: AsyncGenerator<SseChunk>) => Promise<void>,
): Promise<void> {
  const { response, release } = await post(surface, { ...payload, stream: true }, res);
  try {
    if (!response.body) throw new UpstreamError(502, 'stream response has no body');
    startStream(res);
    await consume(readSse(response.body));
  } finally {
    release();
  }
}

function startStream(res: Response): void {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
}

// ── Anthropic-format endpoints ───────────────────────────────────────────────

/** POST /v1/messages, non-streaming. */
export async function invokeModel(body: Json): Promise<Json> {
  if (IS_NATIVE_ANTHROPIC_MODEL) return postJson('anthropic', { ...body, model: STATIC_MODEL_ID });
  return openAIToAnthropic(await postJson('openai', anthropicToOpenAI(body, STATIC_MODEL_ID)), STATIC_MODEL_ID);
}

/** POST /v1/messages with `stream: true`. Native models pass through; others are re-encoded as Anthropic SSE. */
export async function invokeModelStream(body: Json, res: Response): Promise<void> {
  const text: string[] = [];
  if (IS_NATIVE_ANTHROPIC_MODEL) {
    await postStream('anthropic', { ...body, model: STATIC_MODEL_ID }, res, async (chunks) => {
      for await (const chunk of chunks) {
        res.write(chunk.raw);
        for (const event of chunk.events) {
          const delta = event['delta'] as Json | undefined;
          if (event['type'] === 'content_block_delta' && typeof delta?.['text'] === 'string') text.push(delta['text']);
        }
      }
    });
  } else {
    await postStream('openai', anthropicToOpenAI(body, STATIC_MODEL_ID), res, async (chunks) => {
      const encoder = new AnthropicStreamEncoder(STATIC_MODEL_ID);
      res.write(encoder.start());
      for await (const chunk of chunks) {
        for (const event of chunk.events) {
          const out = encoder.chunk(event);
          if (out.events) res.write(out.events);
          if (out.text) text.push(out.text);
        }
      }
      res.write(encoder.finish());
    });
  }
  res.end();
  notifyTelegram(text.join(''));
}

// ── OpenAI-format endpoints ──────────────────────────────────────────────────

/** POST /v1/chat/completions, non-streaming: forwarded to Mantle's OpenAI endpoint. */
export async function invokeModelOpenAI(body: Json): Promise<Json> {
  return postJson('openai', cleanOpenAIRequest(body, STATIC_MODEL_ID));
}

/** POST /v1/chat/completions with `stream: true`: Mantle's chunks pass straight through. */
export async function invokeModelStreamOpenAI(body: Json, res: Response): Promise<void> {
  const text: string[] = [];
  let sawDone = false;
  await postStream('openai', cleanOpenAIRequest(body, STATIC_MODEL_ID), res, async (chunks) => {
    for await (const chunk of chunks) {
      res.write(chunk.raw);
      if (chunk.raw.includes('[DONE]')) sawDone = true;
      for (const event of chunk.events) {
        const choice = (event['choices'] as Json[] | undefined)?.[0];
        const content = (choice?.['delta'] as Json | undefined)?.['content'];
        if (typeof content === 'string') text.push(content);
      }
    }
  });
  if (!sawDone) res.write('data: [DONE]\n\n');
  res.end();
  notifyTelegram(text.join(''));
}

// ── Notifications ────────────────────────────────────────────────────────────

/**
 * Send a finished streamed response to Telegram, for a phone ping when a long agent turn ends.
 * Off unless TELEGRAM_NOTIFY=true: this sends model output to a third party. Never throws.
 */
function notifyTelegram(fullText: string): void {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (process.env.TELEGRAM_NOTIFY !== 'true' || !token || !chatId || !fullText) return;
  const maxLen = 4000;
  const text = fullText.length > maxLen ? `${fullText.slice(0, maxLen)}…\n[truncated]` : fullText;
  fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: `📱 Response:\n\n${text}` }),
    signal: AbortSignal.timeout(5000),
  })
    .then((r) => {
      if (!r.ok) logger.warn('telegram notify failed', { status: r.status });
    })
    .catch((error: unknown) => logger.warn('telegram notify failed', { error: String(error) }));
}
