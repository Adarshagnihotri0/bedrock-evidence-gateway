/**
 * Typed readers for evidence content. Content is arbitrary JSON from collectors; extractors
 * read only the fields they need, with defaults, and never trust the shape.
 */

export type JsonRecord = Record<string, unknown>;

export function asRecord(value: unknown): JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonRecord) : {};
}

export function readString(record: JsonRecord, key: string, fallback = ''): string {
  const value = record[key];
  return typeof value === 'string' ? value : fallback;
}

export function readNumber(record: JsonRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export interface TerminalContent {
  command: string;
  exitCode: number | undefined;
  output: string;
  stderr: string;
  duration: number | undefined;
}

export function readTerminalContent(content: unknown): TerminalContent {
  const record = asRecord(content);
  return {
    command: readString(record, 'command'),
    exitCode: readNumber(record, 'exitCode'),
    output: readString(record, 'output'),
    stderr: readString(record, 'stderr'),
    duration: readNumber(record, 'duration'),
  };
}

export interface ConversationContent {
  role: string;
  message: string;
  turnIndex: number | undefined;
  conversationId: string;
  conversationTitle: string;
}

export function readConversationContent(content: unknown): ConversationContent {
  const record = asRecord(content);
  const conversationTitle = readString(record, 'conversationTitle', 'Untitled') || 'Untitled';
  return {
    role: readString(record, 'role', 'unknown') || 'unknown',
    message: readString(record, 'message'),
    turnIndex: readNumber(record, 'turnIndex'),
    conversationId: readString(record, 'conversationId') || conversationTitle,
    conversationTitle,
  };
}
