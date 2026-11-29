import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApp, responsesToChatCompletions } from '../../src/server';
import type { ExecutionTraceRow } from '../../src/tracing';

const realFetch = globalThis.fetch;
let upstream: (url: string, init: RequestInit) => Response;
let upstreamCalls: Array<{ url: string; body: Record<string, unknown> }>;

beforeEach(() => {
  upstreamCalls = [];
  jest.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = String(input);
    if (url.startsWith('http://127.0.0.1')) return realFetch(input, init);
    upstreamCalls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
    return Promise.resolve(upstream(url, init ?? {}));
  });
});
afterEach(() => jest.restoreAllMocks());

async function serve(options: Parameters<typeof createApp>[0]): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = await new Promise((resolve) => {
    const s = createApp({ recall: null, ...options }).listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(() => r())) };
}

function sse(lines: string[]): Response {
  return new Response(lines.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const anthropicRequest = { model: 'claude-sonnet', max_tokens: 50, system: [{ type: 'text', text: 'sys' }], messages: [{ role: 'user', content: 'hi' }] };

describe('HTTP API', () => {
  it('requires the proxy key on model routes but not on /health', async () => {
    upstream = () => Response.json({ choices: [{ message: { content: 'ok' } }] });
    const app = await serve({ apiKey: 'secret' });
    try {
      expect((await fetch(`${app.url}/health`)).status).toBe(200);
      const denied = await fetch(`${app.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(anthropicRequest) });
      expect(denied.status).toBe(401);
      const allowed = await fetch(`${app.url}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'secret' },
        body: JSON.stringify(anthropicRequest),
      });
      expect(allowed.status).toBe(200);
      expect(upstreamCalls).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('translates a non-native model to Mantle OpenAI and back, and records a trace', async () => {
    upstream = () => Response.json({ id: 'c1', choices: [{ finish_reason: 'stop', message: { content: 'Hello' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } });
    const rows: ExecutionTraceRow[] = [];
    const app = await serve({ traceSink: (row) => rows.push(row) });
    try {
      const res = await fetch(`${app.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(anthropicRequest) });
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ type: 'message', content: [{ type: 'text', text: 'Hello' }], stop_reason: 'end_turn' });
      expect(upstreamCalls[0].url).toMatch(/\/v1\/chat\/completions$/);
      expect(upstreamCalls[0].body['messages']).toEqual([{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }]);

      await new Promise((r) => setTimeout(r, 20));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ route: 'anthropic', status: 'success', error_message: null });
      expect(rows[0].adapter_ms).not.toBeNull();
      expect(res.headers.get('x-trace-id')).toBe(rows[0].trace_id);
    } finally {
      await app.close();
    }
  });

  it('re-encodes an OpenAI stream as Anthropic SSE', async () => {
    upstream = () =>
      sse([
        'data: {"choices":[{"delta":{"content":"He"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"y"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    const app = await serve({});
    try {
      const res = await fetch(`${app.url}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...anthropicRequest, stream: true }),
      });
      const text = await res.text();
      expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
      expect(text.startsWith('event: message_start')).toBe(true);
      expect(text).toContain('"text":"He"');
      expect(text).toContain('"text":"y"');
      expect(text.trimEnd().endsWith('data: {"type":"message_stop"}')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('passes upstream status codes through in the client format', async () => {
    upstream = () => new Response('slow down', { status: 429 });
    const rows: ExecutionTraceRow[] = [];
    const app = await serve({ traceSink: (row) => rows.push(row) });
    try {
      const res = await fetch(`${app.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(res.status).toBe(429);
      expect(res.headers.get('retry-after')).toBe('2');
      expect(await res.json()).toMatchObject({ error: { type: 'rate_limit_error', code: 429 } });
      await new Promise((r) => setTimeout(r, 20));
      expect(rows[0]).toMatchObject({ route: 'openai', status: 'error' });
      expect(rows[0].error_message).toContain('429');
    } finally {
      await app.close();
    }
  });
});

describe('Responses API conversion', () => {
  it('turns input and instructions into messages with plain text parts', () => {
    expect(
      responsesToChatCompletions({
        model: 'x',
        instructions: 'Be careful.',
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
      }),
    ).toEqual({
      model: 'x',
      messages: [
        { role: 'system', content: 'Be careful.' },
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      ],
    });
  });
});
