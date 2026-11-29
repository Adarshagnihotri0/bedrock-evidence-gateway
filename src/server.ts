import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import { invokeModel, invokeModelOpenAI, invokeModelStream, invokeModelStreamOpenAI } from './bedrock';
import { AVAILABLE_MODELS, STATIC_MODEL_ID } from './model';
import { recall, recallOptionsFromEnv, type JsonObject, type Recaller, type RecallOptions } from './memory/recall';
import { getRecaller } from './memory/recaller';
import { traceMiddleware, type Trace, type TraceSink } from './tracing';
import { logger } from './utils/logger';

export interface AppOptions {
  /** Where execution traces go. Omit to record none. */
  traceSink?: TraceSink;
  /** Require this key (x-api-key or `Authorization: Bearer`) on every route except /health. */
  apiKey?: string;
  /** Memory recall settings. Defaults to the environment (MEMORY_RECALL=true). */
  recall?: RecallOptions | null;
  recaller?: () => Recaller;
}

type Format = 'anthropic' | 'openai';

export function createApp(options: AppOptions = {}): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '10mb' }));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  if (options.apiKey) app.use(requireKey(options.apiKey));
  if (options.traceSink) app.use(traceMiddleware(options.traceSink));

  // Request log: metadata only. Bodies carry prompts and are never logged.
  app.use((req, _res, next) => {
    logger.debug('request', { method: req.method, url: req.url, trace_id: req.trace?.id });
    next();
  });

  const recallOptions = options.recall === undefined ? recallOptionsFromEnv() : options.recall;
  const recaller = options.recaller ?? getRecaller;
  if (recallOptions) logger.info('memory recall enabled', { ...recallOptions });

  /** Append recalled project memory to the request when recall is on. Never fails the request. */
  async function withMemory(body: JsonObject, format: Format, trace?: Trace): Promise<JsonObject> {
    if (!recallOptions) return body;
    const run = (): Promise<JsonObject> =>
      recall(body, format, recaller(), {
        ...recallOptions,
        onError: (error) => logger.warn('memory recall failed; continuing without memory', { error: String(error) }),
      }).then((result) => {
        logger.debug('memory recall', { recalled: result.recalled, skipped: result.skipped, trace_id: trace?.id });
        return result.body;
      });
    return trace ? trace.time('memory_recall', run) : run();
  }

  /** Shared handler shape: prepare the body, then call Mantle, timing and reporting both. */
  function handle(format: Format, prepare: (body: JsonObject) => JsonObject, call: (body: JsonObject, res: express.Response) => Promise<void>) {
    return async (req: express.Request, res: express.Response): Promise<void> => {
      const trace = req.trace;
      trace?.routed();
      try {
        const body = await withMemory(prepare(asObject(req.body)), format, trace);
        logger.info(`${format} request`, { stream: body['stream'] === true, model: STATIC_MODEL_ID, trace_id: trace?.id });
        await (trace ? trace.time('upstream', () => call(body, res)) : call(body, res));
      } catch (err: unknown) {
        trace?.fail(err instanceof Error ? err.message : String(err));
        sendError(res, err, format);
      }
    };
  }

  // Claude Code reads the model list on startup.
  app.get('/v1/models', (_req, res) => {
    res.json({ object: 'list', data: AVAILABLE_MODELS });
  });

  app.post(
    '/v1/messages',
    handle('anthropic', (b) => b, async (body, res) => {
      if (body['stream'] === true) await invokeModelStream(body, res);
      else res.json(await invokeModel(body));
    }),
  );

  const openai = async (body: JsonObject, res: express.Response): Promise<void> => {
    if (body['stream'] === true) await invokeModelStreamOpenAI(body, res);
    else res.json(await invokeModelOpenAI(body));
  };

  app.post('/v1/chat/completions', handle('openai', (b) => b, openai));

  // Legacy completions: the prompt becomes one user message.
  app.post(
    '/v1/completions',
    handle('openai', (body) => {
      const { prompt, ...rest } = body;
      return { ...rest, messages: [{ role: 'user', content: typeof prompt === 'string' ? prompt : '' }] };
    }, openai),
  );

  // Responses API (OpenHands): requests are converted to Chat Completions; answers come back in that shape.
  app.post('/v1/responses', handle('openai', responsesToChatCompletions, openai));

  return app;
}

/** Map an error to an HTTP status and a body in the client's format. */
export function sendError(res: express.Response, err: unknown, format: Format): void {
  const message = err instanceof Error ? err.message : String(err);
  const explicit = (err as { status?: unknown } | null)?.status;
  const status = typeof explicit === 'number' && explicit >= 400 && explicit <= 599 ? explicit : 502;
  logger.error('request failed', { status, message });
  if (res.headersSent) {
    res.end();
    return;
  }
  if (status === 429) res.setHeader('Retry-After', '2');
  const type = status === 429 ? 'rate_limit_error' : status >= 500 ? 'api_error' : 'invalid_request_error';
  if (format === 'anthropic') res.status(status).json({ type: 'error', error: { type, message } });
  else res.status(status).json({ error: { message, type, code: status } });
}

function requireKey(expected: string): express.RequestHandler {
  const want = Buffer.from(expected);
  return (req, res, next) => {
    const header = req.get('x-api-key') ?? req.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
    const got = Buffer.from(header);
    if (got.length === want.length && timingSafeEqual(got, want)) return next();
    res.status(401).json({ type: 'error', error: { type: 'authentication_error', message: 'invalid or missing API key' } });
  };
}

function asObject(body: unknown): JsonObject {
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as JsonObject) : {};
}

/**
 * Responses API request → Chat Completions request. `input` becomes `messages`, and Responses
 * content parts (`input_text`, `output_text`) become plain `text` parts.
 */
export function responsesToChatCompletions(body: JsonObject): JsonObject {
  if (Array.isArray(body['messages'])) return body;
  const { input, instructions, ...rest } = body;
  const messages: JsonObject[] = [];
  if (typeof instructions === 'string' && instructions) messages.push({ role: 'system', content: instructions });

  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input as unknown[]) {
      if (typeof item === 'string') {
        messages.push({ role: 'user', content: item });
        continue;
      }
      const entry = asObject(item);
      if (typeof entry['role'] !== 'string') continue;
      const content = entry['content'];
      messages.push({
        role: entry['role'],
        content: Array.isArray(content)
          ? (content as unknown[]).map((part) => {
              const p = asObject(part);
              return p['type'] === 'input_text' || p['type'] === 'output_text' ? { type: 'text', text: p['text'] } : p;
            })
          : content,
      });
    }
  }
  return { ...rest, messages };
}
