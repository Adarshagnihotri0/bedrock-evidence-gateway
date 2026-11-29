/**
 * Minimal Server-Sent Events reader: yields the raw bytes of each chunk (for pass-through) and the
 * parsed `data:` JSON payload of each complete event. Handles events split across chunks.
 */

export interface SseChunk {
  /** The decoded text of this network chunk, exactly as received. */
  raw: string;
  /** JSON payloads of the events completed by this chunk. `[DONE]` and non-JSON data are skipped. */
  events: Record<string, unknown>[];
}

export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseChunk> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const raw = decoder.decode(value, { stream: true });
      buffer += raw;
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? '';
      yield { raw, events: parts.map(parseEvent).filter((e): e is Record<string, unknown> => e !== null) };
    }
    const tail = decoder.decode();
    const last = parseEvent(buffer + tail);
    if (tail || last) yield { raw: tail, events: last ? [last] : [] };
  } finally {
    reader.releaseLock();
  }
}

function parseEvent(block: string): Record<string, unknown> | null {
  const data = block
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .join('\n');
  if (!data || data === '[DONE]') return null;
  try {
    const parsed: unknown = JSON.parse(data);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
