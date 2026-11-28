/**
 * OpenAI embedding provider (text-embedding-3-small, 1536 dimensions).
 *
 * Calls the REST API with `fetch` so the project carries no SDK dependency.
 */

import { EmbeddingProvider, validateEmbedding } from './types';

interface EmbeddingResponse {
  data: Array<{ index: number; embedding: number[] }>;
}

export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'openai-text-embedding-3-small';
  readonly model = 'text-embedding-3-small';
  readonly dimension = 1536;

  constructor(
    private readonly apiKey: string | undefined = process.env.OPENAI_API_KEY,
    private readonly baseUrl = process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
  ) {}

  async embed(text: string): Promise<number[]> {
    const [embedding] = await this.embedBatch([text]);
    return embedding;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    if (!this.apiKey) throw new Error('OPENAI_API_KEY is not configured');

    const response = await fetch(`${this.baseUrl}/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ model: this.model, input: texts }),
    });
    if (!response.ok) {
      throw new Error(`OpenAI embeddings error ${response.status}: ${await response.text()}`);
    }

    const body = (await response.json()) as EmbeddingResponse;
    // The API may return items out of order; `index` maps each back to its input.
    const embeddings = [...body.data].sort((a, b) => a.index - b.index).map((item) => item.embedding);
    if (embeddings.length !== texts.length) {
      throw new Error(`OpenAI returned ${embeddings.length} embeddings for ${texts.length} inputs`);
    }
    for (const embedding of embeddings) validateEmbedding(embedding, this.dimension);
    return embeddings;
  }
}
