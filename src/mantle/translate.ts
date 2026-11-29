/**
 * Anthropic Messages ⇄ OpenAI Chat Completions translation for Bedrock Mantle.
 *
 * Mantle serves `anthropic.*` models on its Anthropic endpoint and every other model (GLM, Qwen,
 * DeepSeek, …) only on its OpenAI-compatible endpoint. Clients like Claude Code speak Anthropic, so
 * for those models the request is translated to OpenAI shape and the answer translated back.
 * Everything here is pure: no I/O, no environment.
 */

export type Json = Record<string, unknown>;

const OPENAI_TO_ANTHROPIC_STOP: Record<string, string> = {
  stop: 'end_turn',
  length: 'max_tokens',
  tool_calls: 'tool_use',
  function_call: 'tool_use',
  content_filter: 'end_turn',
};

export function stopReason(finish: unknown): string {
  return (typeof finish === 'string' && OPENAI_TO_ANTHROPIC_STOP[finish]) || 'end_turn';
}

function asObjects(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter((v): v is Json => typeof v === 'object' && v !== null) : [];
}

/** Text of an Anthropic content value: a string, or the text blocks of a block array. */
export function blockText(content: unknown): string {
  if (typeof content === 'string') return content;
  return asObjects(content)
    .filter((b) => b['type'] === 'text' || typeof b['text'] === 'string')
    .map((b) => String(b['text'] ?? ''))
    .join('\n');
}

/** Anthropic request body → OpenAI chat/completions request body for `model`. */
export function anthropicToOpenAI(body: Json, model: string): Json {
  const messages: Json[] = [];

  // Claude Code sends `system` as an array of text blocks (with cache_control); join their text.
  const system = blockText(body['system']);
  if (system) messages.push({ role: 'system', content: system });

  for (const m of asObjects(body['messages'])) {
    const role = m['role'] === 'assistant' ? 'assistant' : 'user';
    const content = m['content'];
    if (typeof content === 'string') {
      messages.push({ role, content });
      continue;
    }

    const textParts: string[] = [];
    const toolCalls: Json[] = [];
    for (const block of asObjects(content)) {
      if (block['type'] === 'text') {
        textParts.push(String(block['text'] ?? ''));
      } else if (block['type'] === 'tool_use') {
        toolCalls.push({
          id: block['id'],
          type: 'function',
          function: { name: block['name'], arguments: JSON.stringify(block['input'] ?? {}) },
        });
      } else if (block['type'] === 'tool_result') {
        const text = blockText(block['content']);
        messages.push({
          role: 'tool',
          tool_call_id: block['tool_use_id'],
          content: block['is_error'] === true ? `Error: ${text}` : text,
        });
      }
    }

    if (textParts.length || toolCalls.length) {
      const msg: Json = { role, content: textParts.join('\n') || null };
      if (toolCalls.length) msg['tool_calls'] = toolCalls;
      messages.push(msg);
    }
  }

  const tools = asObjects(body['tools'])
    .filter((t) => typeof t['name'] === 'string' && t['name'])
    .map((t) => ({
      type: 'function',
      function: {
        name: t['name'],
        ...(t['description'] ? { description: t['description'] } : {}),
        ...(t['input_schema'] ? { parameters: t['input_schema'] } : {}),
      },
    }));

  const stop = body['stop_sequences'];
  return {
    model,
    messages,
    ...(body['max_tokens'] !== undefined ? { max_tokens: body['max_tokens'] } : {}),
    ...(body['temperature'] !== undefined ? { temperature: body['temperature'] } : {}),
    ...(body['top_p'] !== undefined ? { top_p: body['top_p'] } : {}),
    ...(Array.isArray(stop) && stop.length ? { stop } : {}),
    ...(tools.length ? { tools } : {}),
  };
}

/** Non-streaming OpenAI ChatCompletion → Anthropic Messages response. */
export function openAIToAnthropic(json: Json, model: string): Json {
  const choice = asObjects(json['choices'])[0];
  const message = (choice?.['message'] ?? {}) as Json;
  const content: Json[] = [];

  if (typeof message['content'] === 'string' && message['content']) {
    content.push({ type: 'text', text: message['content'] });
  }
  for (const tc of asObjects(message['tool_calls'])) {
    const fn = (tc['function'] ?? {}) as Json;
    content.push({ type: 'tool_use', id: tc['id'], name: fn['name'], input: parseArguments(fn['arguments']) });
  }

  const usage = (json['usage'] ?? {}) as Json;
  return {
    id: typeof json['id'] === 'string' ? json['id'] : `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    content,
    model,
    stop_reason: stopReason(choice?.['finish_reason']),
    stop_sequence: null,
    usage: { input_tokens: usage['prompt_tokens'] ?? 0, output_tokens: usage['completion_tokens'] ?? 0 },
  };
}

function parseArguments(raw: unknown): unknown {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return {};
  }
}

/**
 * Clean an OpenAI-format request before forwarding: pin the model, drop tools without a
 * `function.name`, and omit `tools` when none are left (Mantle rejects `tools: []`).
 */
export function cleanOpenAIRequest(body: Json, model: string): Json {
  const tools = asObjects(body['tools'])
    .map((t) => (t['function'] ?? {}) as Json)
    .filter((fn) => typeof fn['name'] === 'string' && fn['name'])
    .map((fn) => ({
      type: 'function',
      function: {
        name: fn['name'],
        ...(fn['description'] ? { description: fn['description'] } : {}),
        ...(fn['parameters'] ? { parameters: fn['parameters'] } : {}),
      },
    }));
  const payload: Json = { ...body, model };
  if (tools.length) payload['tools'] = tools;
  else delete payload['tools'];
  return payload;
}

/**
 * Turns a stream of OpenAI chat-completion chunks into Anthropic SSE events, one call per chunk.
 * Text goes to content block 0; tool call `i` goes to block `i + 1`.
 */
export class AnthropicStreamEncoder {
  private textStarted = false;
  private readonly toolsStarted = new Set<number>();
  private stop = 'end_turn';
  private outputTokens = 0;

  constructor(private readonly model: string, private readonly id = `msg_${Date.now()}`) {}

  start(): string {
    return (
      sse('message_start', {
        type: 'message_start',
        message: {
          id: this.id,
          type: 'message',
          role: 'assistant',
          content: [],
          model: this.model,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }) + sse('ping', { type: 'ping' })
    );
  }

  /** Events for one OpenAI chunk, and the text it carried (for notifications). */
  chunk(json: Json): { events: string; text: string } {
    let events = '';
    let text = '';
    const choice = asObjects(json['choices'])[0];
    const delta = (choice?.['delta'] ?? {}) as Json;

    if (typeof delta['content'] === 'string' && delta['content']) {
      text = delta['content'];
      if (!this.textStarted) {
        this.textStarted = true;
        events += sse('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        });
      }
      events += sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
    }

    for (const tc of asObjects(delta['tool_calls'])) {
      const index = (typeof tc['index'] === 'number' ? tc['index'] : 0) + 1;
      const fn = (tc['function'] ?? {}) as Json;
      if (!this.toolsStarted.has(index)) {
        this.toolsStarted.add(index);
        events += sse('content_block_start', {
          type: 'content_block_start',
          index,
          content_block: { type: 'tool_use', id: tc['id'], name: fn['name'], input: {} },
        });
      }
      if (typeof fn['arguments'] === 'string' && fn['arguments']) {
        events += sse('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: fn['arguments'] },
        });
      }
    }

    if (choice?.['finish_reason']) this.stop = stopReason(choice['finish_reason']);
    const usage = json['usage'] as Json | undefined;
    if (typeof usage?.['completion_tokens'] === 'number') this.outputTokens = usage['completion_tokens'];
    return { events, text };
  }

  finish(): string {
    let events = '';
    if (this.textStarted) events += sse('content_block_stop', { type: 'content_block_stop', index: 0 });
    for (const index of this.toolsStarted) events += sse('content_block_stop', { type: 'content_block_stop', index });
    events += sse('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: this.stop, stop_sequence: null },
      usage: { output_tokens: this.outputTokens },
    });
    return events + sse('message_stop', { type: 'message_stop' });
  }
}

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}
