/**
 * Structured logger (Winston). Pass `{ trace_id }` in the metadata to prefix a line with its trace.
 * Never log prompt or response text: metadata only.
 */

import winston from 'winston';

/**
 * Create base Winston logger instance
 */
const baseLogger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json()
  ),
  defaultMeta: { service: 'bedrock-proxy' },
  transports: [
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.printf(({ level, message, timestamp, trace_id, ...meta }) => {
          const tracePrefix = trace_id && typeof trace_id === 'string' ? `[${trace_id}] ` : '';
          const ts = typeof timestamp === 'string' ? timestamp : String(timestamp);
          const lvl = typeof level === 'string' ? level : String(level);
          const msg = typeof message === 'string' ? message : String(message);
          return `${ts} ${lvl}: ${tracePrefix}${msg} ${Object.keys(meta).length ? JSON.stringify(meta) : ''}`;
        })
      )
    })
  ]
});

/**
 * Export base logger for system-level logs
 */
export const logger = baseLogger;
