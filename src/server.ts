import express from 'express';
import { invokeModel, invokeModelStream, invokeModelOpenAI, invokeModelStreamOpenAI } from './bedrock';
import { AVAILABLE_MODELS, STATIC_MODEL_ID } from './adapters';
import { storeConversationMemory, getRecentHistory, clearMemorySession, getMemoryStats } from './middleware/memory';
import { recall, recallOptionsFromEnv, type JsonObject } from './memory/recall';
import { getRecaller } from './memory/recaller';
import { logger } from './utils/logger';

const app = express();
app.use(express.json({ limit: '10mb' }));

// Legacy: mirror conversations into Graphiti. The evidence → knowledge pipeline is fed by `npm run ingest`.
if (process.env.ENABLE_MEMORY_INTEGRATION === 'true') {
  app.use(storeConversationMemory);
  logger.info('Graphiti conversation mirroring enabled');
}

// Request log: metadata only. Bodies carry prompts and are never logged.
app.use((req, _res, next) => {
  logger.debug('request', { method: req.method, url: req.url, ip: req.ip });
  next();
});

const recallOptions = recallOptionsFromEnv();
if (recallOptions) logger.info('memory recall enabled', { ...recallOptions });

/** Append recalled project memory to the request when MEMORY_RECALL=true. Never fails the request. */
async function withMemory(body: JsonObject, format: 'anthropic' | 'openai'): Promise<JsonObject> {
  if (!recallOptions) return body;
  const result = await recall(body, format, getRecaller(), {
    ...recallOptions,
    onError: (error) => logger.warn('memory recall failed; continuing without memory', { error: String(error) }),
  });
  logger.debug('memory recall', { recalled: result.recalled, skipped: result.skipped });
  return result.body;
}

function sendError(res: express.Response, err: unknown, format: 'anthropic' | 'openai'): void {
  const message = err instanceof Error ? err.message : String(err);
  const explicit = (err as { status?: unknown })?.status;
  const parsed = /\b(\d{3})\b/.exec(message)?.[1];
  const candidate = typeof explicit === 'number' ? explicit : parsed ? Number(parsed) : 500;
  const status = candidate >= 400 && candidate <= 599 ? candidate : 500;
  logger.error('upstream error', { status, message });
  if (res.headersSent) {
    res.end();
    return;
  }
  if (status === 429) res.setHeader('Retry-After', '2');
  const type = status === 429 ? 'rate_limit_error' : 'bedrock_error';
  if (format === 'anthropic') res.status(status).json({ type: 'error', error: { type, message } });
  else res.status(status).json({ error: { message, type, code: status } });
}

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// Claude Code reads the model list on startup.
app.get('/v1/models', (_req, res) => {
  res.json({ object: 'list', data: AVAILABLE_MODELS });
});

app.post('/v1/messages', async (req, res) => {
  try {
    const body = await withMemory(req.body as JsonObject, 'anthropic');
    logger.info('anthropic request', { stream: body['stream'] === true, model: STATIC_MODEL_ID });
    if (body['stream'] === true) await invokeModelStream(body, res);
    else res.json(await invokeModel(body));
  } catch (err: unknown) {
    sendError(res, err, 'anthropic');
  }
});

// Legacy completions: wrap the prompt as one user message.
app.post('/v1/completions', async (req, res) => {
  try {
    const body = req.body as JsonObject;
    const prompt = typeof body['prompt'] === 'string' ? body['prompt'] : '';
    const chatBody: JsonObject = { ...body, messages: [{ role: 'user', content: prompt }] };
    delete chatBody['prompt'];
    if (chatBody['stream'] === true) await invokeModelStreamOpenAI(chatBody, res);
    else res.json(await invokeModelOpenAI(chatBody));
  } catch (err: unknown) {
    sendError(res, err, 'openai');
  }
});

app.post('/v1/chat/completions', async (req, res) => {
  try {
    const body = await withMemory(req.body as JsonObject, 'openai');
    logger.info('openai request', { stream: body['stream'] === true, model: STATIC_MODEL_ID });
    if (body['stream'] === true) await invokeModelStreamOpenAI(body, res);
    else res.json(await invokeModelOpenAI(body));
  } catch (err: unknown) {
    sendError(res, err, 'openai');
  }
});

// ── OpenAI responses endpoint (for OpenHands compatibility) ───────────────────
// The Responses API uses `input` instead of `messages`. Convert to Chat Completions format.
function responsesApiToChatCompletions(body: Record<string, unknown>): Record<string, unknown> {
  // If already has `messages`, no conversion needed
  if (body['messages']) return body;

  const input = body['input'];
  let messages: Record<string, unknown>[];

  if (typeof input === 'string') {
    messages = [{ role: 'user', content: input }];
  } else if (Array.isArray(input)) {
    messages = (input as Record<string, unknown>[]).map((item) => {
      // Responses API message items may use `content` arrays with typed blocks
      if (item['role'] && item['content'] !== undefined) return item;
      // Fallback: wrap as user message
      return { role: 'user', content: String(item) };
    });
  } else {
    messages = [];
  }

  const converted: Record<string, unknown> = { ...body, messages };
  delete converted['input'];

  // Responses API tools use the same format as Chat Completions, no conversion needed
  return converted;
}

app.post('/v1/responses', async (req, res) => {
  try {
    const body = await withMemory(responsesApiToChatCompletions(req.body as JsonObject), 'openai');
    if (body['stream'] === true) await invokeModelStreamOpenAI(body, res);
    else res.json(await invokeModelOpenAI(body));
  } catch (err: unknown) {
    sendError(res, err, 'openai');
  }
});

// ── Memory endpoints (for Graphiti integration) ────────────────────────────────
app.get('/memory/stats', async (_req, res) => {
  try {
    const stats = await getMemoryStats();
    res.json(stats);
  } catch (error) {
    res.status(500).json({ error: 'Failed to get memory stats' });
  }
});

app.get('/memory/history', async (req, res) => {
  try {
    const limit = parseInt(req.query['limit'] as string) || 20;
    const sessionId = req.query['sessionId'] as string | undefined;
    const history = await getRecentHistory(limit, sessionId);
    res.json(history);
  } catch (error) {
    res.status(500).json({ error: 'Failed to get memory history' });
  }
});

app.delete('/memory/session/:sessionId', async (req, res) => {
  try {
    await clearMemorySession(req.params['sessionId'] || 'default');
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to clear session' });
  }
});

export default app;
