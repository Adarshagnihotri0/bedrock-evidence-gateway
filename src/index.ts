import 'dotenv/config';
import { Pool } from 'pg';
import { createApp } from './server';
import { postgresTraceSink } from './tracing';
import { logger } from './utils/logger';

const PORT = Number.parseInt(process.env.PORT ?? '3000', 10);
// Loopback by default: the proxy spends your Bedrock key, so it should not be reachable from the network
// unless you choose that (HOST=0.0.0.0) and set PROXY_API_KEY.
const HOST = process.env.HOST ?? '127.0.0.1';
const API_KEY = process.env.PROXY_API_KEY || undefined;

if (HOST !== '127.0.0.1' && HOST !== 'localhost' && HOST !== '::1' && !API_KEY) {
  logger.warn('listening beyond localhost without PROXY_API_KEY: anyone who can reach this port can use your Bedrock key', { HOST });
}

const pool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, max: 5 }) : undefined;
pool?.on('error', (error) => logger.warn('postgres pool error', { error: String(error) }));

const app = createApp({ traceSink: pool && postgresTraceSink(pool), apiKey: API_KEY });

const server = app.listen(PORT, HOST, () => {
  logger.info(`Bedrock proxy listening on http://${HOST}:${PORT}`, { traces: Boolean(pool), auth: Boolean(API_KEY) });
  logger.info(
    `Claude Code: export ANTHROPIC_BASE_URL=http://localhost:${PORT} ANTHROPIC_API_KEY=${API_KEY ? '<PROXY_API_KEY>' : 'dummy'}`,
  );
});

function shutdown(signal: string): void {
  logger.info(`${signal}: shutting down`);
  server.close(() => {
    void (pool?.end() ?? Promise.resolve()).finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
