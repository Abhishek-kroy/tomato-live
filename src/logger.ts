// One JSON logger for the whole process (Fastify uses it too, so request logs and app logs share a format).
// Each module takes a child with its name, so every line says where it came from: {"module":"dispatch",...}
// Never log secrets: no tokens, API keys, passwords or connection strings.
import pino from 'pino';
import { config } from './config.js';

export const logger = pino({ level: config.LOG_LEVEL });

export const moduleLogger = (name: string) => logger.child({ module: name });
