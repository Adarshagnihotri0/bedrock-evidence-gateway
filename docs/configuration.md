# Configuration

Everything is configured through environment variables (or a `.env` file; see `.env.example`).
Nothing else is read at runtime.

## Proxy

| Variable | Default | What it does |
|---|---|---|
| `BEDROCK_MANTLE_API_KEY` | (required) | Bedrock API key for the Mantle endpoint. Mantle uses API keys, not SigV4 access keys. |
| `AWS_REGION` | `ap-south-1` | Region of the Mantle endpoint (`https://bedrock-mantle.<region>.api.aws`). |
| `ANTHROPIC_BEDROCK_MANTLE_BASE_URL` | derived from the region | Override the Mantle endpoint. |
| `BEDROCK_MODEL_ID` | `zai.glm-5` | The one model served. `anthropic.*` models are forwarded in Anthropic format; every other model is translated to Mantle's OpenAI-compatible API and back. Responses and `GET /v1/models` always report this ID. |
| `HOST` | `127.0.0.1` | Listen address. Use `0.0.0.0` only together with `PROXY_API_KEY`: the proxy spends your Bedrock key. |
| `PORT` | `3000` | Listen port. |
| `PROXY_API_KEY` | (none) | When set, every route except `/health` requires it, as `x-api-key` (Claude Code sends `ANTHROPIC_API_KEY` this way) or `Authorization: Bearer`. |
| `MANTLE_TIMEOUT_MS` | `300000` | Limit for a whole Bedrock request, streams included. Requests are also aborted when the client disconnects. |
| `LOG_LEVEL` | `info` | Winston log level. Logs carry metadata only, never prompt or response text. |

Use it from Claude Code:

```bash
export ANTHROPIC_BASE_URL=http://localhost:3000
export ANTHROPIC_API_KEY=<PROXY_API_KEY, or any value when it is not set>
claude
```

## Stores

| Variable | Default | What it does |
|---|---|---|
| `DATABASE_URL` | (none) | PostgreSQL, the source of truth for evidence and knowledge (`npm run migrate`). When set, the proxy also records one execution trace per request in `execution_traces`. |
| `NEO4J_URI`, `NEO4J_USER`, `NEO4J_PASSWORD` | `bolt://localhost:7687`, `neo4j`, (required) | The rebuildable vector projection used by retrieval. |
| `BEDROCK_EMBEDDING_MODEL` | `amazon.titan-embed-text-v1` | Embedding model. Each node records the model that embedded it, and search only compares a query with vectors from the same model. Run `npm run embeddings:backfill` after changing it. |

## Memory recall

| Variable | Default | What it does |
|---|---|---|
| `MEMORY_RECALL` | `false` | Append relevant project facts to each request's system prompt. |
| `MEMORY_RECALL_TIMEOUT_MS` | `400` | Time budget. Recall fails open: a slow or broken store sends the request unchanged. |
| `MEMORY_RECALL_LIMIT` | `8` | Maximum facts appended. |
| `MEMORY_RECALL_MIN_SCORE` | `0.75` | Minimum vector similarity. |
| `MEMORY_REPOSITORY` | (none) | Only recall facts seen in this repository. Also the default repository for `npm run ingest`. |

## Notifications

| Variable | Default | What it does |
|---|---|---|
| `TELEGRAM_NOTIFY` | `false` | Send each finished streamed answer to Telegram. This sends model output to a third party. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | (none) | The bot and chat. `scripts/integrations/telegram/get-telegram-chat-id.js` finds the chat ID. |

## Execution traces

With `DATABASE_URL` set, every model request writes one row to `execution_traces`: route,
`routing_ms` (arrival to handler), `prompt_build_ms` (memory recall), `adapter_ms` (the Bedrock
call, whole stream included), wall-clock `total_ms`, status (`success`, `error`, `aborted`) and
the error message. The trace ID is returned in the `x-trace-id` response header. Saving is
fire-and-forget and never affects the request.

```sql
SELECT route, status, percentile_cont(0.95) WITHIN GROUP (ORDER BY total_ms) AS p95_ms, count(*)
FROM execution_traces
WHERE created_at > now() - interval '1 day'
GROUP BY route, status;
```
