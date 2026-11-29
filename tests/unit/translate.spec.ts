import { AnthropicStreamEncoder, anthropicToOpenAI, cleanOpenAIRequest, openAIToAnthropic } from '../../src/mantle/translate';
import { readSse } from '../../src/mantle/sse';

const MODEL = 'zai.glm-5';

describe('Anthropic → OpenAI request', () => {
  it('joins a block-array system prompt as text (Claude Code sends system as blocks)', () => {
    const out = anthropicToOpenAI(
      {
        system: [
          { type: 'text', text: 'You are Claude Code.', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'Be brief.' },
        ],
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 100,
      },
      MODEL,
    );
    expect(out['messages']).toEqual([
      { role: 'system', content: 'You are Claude Code.\nBe brief.' },
      { role: 'user', content: 'hi' },
    ]);
    expect(out['model']).toBe(MODEL);
  });

  it('maps tool use, tool results (with errors) and stop sequences', () => {
    const out = anthropicToOpenAI(
      {
        messages: [
          { role: 'assistant', content: [{ type: 'text', text: 'Running it.' }, { type: 'tool_use', id: 't1', name: 'bash', input: { cmd: 'ls' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: [{ type: 'text', text: 'not found' }] }] },
        ],
        tools: [{ name: 'bash', description: 'Run a command', input_schema: { type: 'object' } }, { description: 'nameless' }],
        stop_sequences: ['</done>'],
      },
      MODEL,
    );
    expect(out['messages']).toEqual([
      {
        role: 'assistant',
        content: 'Running it.',
        tool_calls: [{ id: 't1', type: 'function', function: { name: 'bash', arguments: '{"cmd":"ls"}' } }],
      },
      { role: 'tool', tool_call_id: 't1', content: 'Error: not found' },
    ]);
    expect(out['tools']).toEqual([{ type: 'function', function: { name: 'bash', description: 'Run a command', parameters: { type: 'object' } } }]);
    expect(out['stop']).toEqual(['</done>']);
  });
});

describe('OpenAI → Anthropic response', () => {
  it('converts text, tool calls, stop reason and usage', () => {
    const out = openAIToAnthropic(
      {
        id: 'c1',
        choices: [
          {
            finish_reason: 'tool_calls',
            message: { content: 'ok', tool_calls: [{ id: 't1', function: { name: 'bash', arguments: '{"cmd":"ls"}' } }] },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 3 },
      },
      MODEL,
    );
    expect(out).toMatchObject({
      id: 'c1',
      model: MODEL,
      stop_reason: 'tool_use',
      content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 't1', name: 'bash', input: { cmd: 'ls' } }],
      usage: { input_tokens: 10, output_tokens: 3 },
    });
  });

  it('survives malformed tool arguments', () => {
    const out = openAIToAnthropic({ choices: [{ message: { tool_calls: [{ id: 't', function: { name: 'x', arguments: '{oops' } }] } }] }, MODEL);
    expect((out['content'] as unknown[])[0]).toMatchObject({ input: {} });
  });
});

describe('OpenAI request cleaning', () => {
  it('pins the model and drops an empty tools list (Mantle rejects tools: [])', () => {
    const out = cleanOpenAIRequest({ model: 'gpt-4o', tools: [{ type: 'function', function: {} }], messages: [] }, MODEL);
    expect(out['model']).toBe(MODEL);
    expect(out).not.toHaveProperty('tools');
  });
});

describe('Anthropic stream encoder', () => {
  it('emits a well-formed Anthropic event sequence for text and a tool call', () => {
    const enc = new AnthropicStreamEncoder(MODEL, 'msg_1');
    let out = enc.start();
    out += enc.chunk({ choices: [{ delta: { content: 'Hel' } }] }).events;
    out += enc.chunk({ choices: [{ delta: { content: 'lo' } }] }).events;
    out += enc.chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 't1', function: { name: 'bash', arguments: '{"a"' } }] } }] }).events;
    out += enc.chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':1}' } }] }, finish_reason: 'tool_calls' }], usage: { completion_tokens: 7 } }).events;
    out += enc.finish();

    const events = [...out.matchAll(/^event: (\S+)$/gm)].map((m) => m[1]);
    expect(events).toEqual([
      'message_start', 'ping',
      'content_block_start', 'content_block_delta', 'content_block_delta',
      'content_block_start', 'content_block_delta', 'content_block_delta',
      'content_block_stop', 'content_block_stop',
      'message_delta', 'message_stop',
    ]);
    expect(out).toContain('"stop_reason":"tool_use"');
    expect(out).toContain('"output_tokens":7');
  });
});

describe('SSE reader', () => {
  function stream(chunks: string[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(encoder.encode(c));
        controller.close();
      },
    });
  }

  it('reassembles events split across chunks and skips [DONE]', async () => {
    const seen: unknown[] = [];
    let raw = '';
    for await (const chunk of readSse(stream(['data: {"a":', '1}\n\ndata: {"b":2}\n', '\ndata: [DONE]\n\n']))) {
      raw += chunk.raw;
      seen.push(...chunk.events);
    }
    expect(seen).toEqual([{ a: 1 }, { b: 2 }]);
    expect(raw).toBe('data: {"a":1}\n\ndata: {"b":2}\n\ndata: [DONE]\n\n');
  });

  it('parses a final event without a trailing blank line', async () => {
    const seen: unknown[] = [];
    for await (const chunk of readSse(stream(['data: {"last":true}']))) seen.push(...chunk.events);
    expect(seen).toEqual([{ last: true }]);
  });
});
