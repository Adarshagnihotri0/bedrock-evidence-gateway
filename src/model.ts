/**
 * The one model this gateway serves. Every response and GET /v1/models report this ID,
 * so clients always see the model that actually ran (DR-001).
 *
 * Set BEDROCK_MODEL_ID to any model on your Bedrock Mantle endpoint. `anthropic.*` models are
 * forwarded in Anthropic format; every other model goes through Mantle's OpenAI-compatible API.
 */
export const STATIC_MODEL_ID = process.env.BEDROCK_MODEL_ID?.trim() || 'zai.glm-5';

/** Model list returned by GET /v1/models. */
export const AVAILABLE_MODELS = [
  { id: STATIC_MODEL_ID, object: 'model', created: 1747958400, owned_by: 'aws-bedrock' },
] as const;
