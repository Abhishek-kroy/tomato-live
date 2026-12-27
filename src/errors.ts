// One error format for every response: {"error": {"code", "message", "details"}}.
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from '@fastify/type-provider-zod';

export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const forbidden = (msg = 'You are not allowed to do this') => new AppError(403, 'FORBIDDEN', msg);
export const conflict = (code: string, msg: string, details?: unknown) => new AppError(409, code, msg, details);
export const badRequest = (msg: string, details?: unknown) => new AppError(400, 'VALIDATION_ERROR', msg, details);

export function errorBody(code: string, message: string, details?: unknown) {
  return { error: { code, message, ...(details === undefined ? {} : { details }) } };
}

export function errorHandler(err: FastifyError, req: FastifyRequest, reply: FastifyReply) {
  if (err instanceof AppError) {
    // Expected rejections (409 races, 404s, 401s): info, with the code, so the log says why a request failed.
    req.log.info({ code: err.code, status: err.status }, err.message);
    return reply.status(err.status).send(errorBody(err.code, err.message, err.details));
  }
  if (hasZodFastifySchemaValidationErrors(err)) {
    const details = err.validation.map((v) => ({ path: v.instancePath, message: v.message }));
    req.log.info({ code: 'VALIDATION_ERROR', details }, 'request validation failed');
    return reply.status(400).send(errorBody('VALIDATION_ERROR', 'Request validation failed', details));
  }
  if (err.statusCode === 429) {
    return reply.status(429).send(errorBody('RATE_LIMITED', 'Too many requests'));
  }
  if (err.statusCode === 413) {
    return reply.status(413).send(errorBody('PAYLOAD_TOO_LARGE', 'Request body is too large'));
  }
  if (err.statusCode && err.statusCode < 500) {
    return reply.status(err.statusCode).send(errorBody(err.code ?? 'BAD_REQUEST', err.message));
  }
  req.log.error({ err }, 'unhandled error');
  return reply.status(500).send(errorBody('INTERNAL', 'Something went wrong'));
}
