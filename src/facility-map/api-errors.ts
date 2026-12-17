import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(ApiExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const request = http.getRequest<Request & { correlationId?: string }>();
    const response = http.getResponse<Response>();
    const correlationId = request.correlationId ?? randomUUID();
    if (!(exception instanceof HttpException)) {
      const candidate = exception && typeof exception === 'object'
        ? exception as { code?: unknown; name?: unknown }
        : {};
      const rawCode = typeof candidate.code === 'string' ? candidate.code
        : typeof candidate.name === 'string' ? candidate.name : 'UNKNOWN';
      const safeCode = /^[A-Za-z0-9_]+$/u.test(rawCode) ? rawCode : 'UNKNOWN';
      this.logger.error(JSON.stringify({
        event: 'unhandled_request_failure',
        correlation_id: correlationId,
        error_code: safeCode,
      }));
    }
    const status = exception instanceof HttpException
      ? exception.getStatus()
      : HttpStatus.INTERNAL_SERVER_ERROR;
    const body = exception instanceof HttpException ? exception.getResponse() : undefined;
    const code = typeof body === 'object' && body && 'code' in body
      ? String(body.code)
      : status === 404 ? 'NOT_FOUND'
        : status === 400 ? 'VALIDATION_ERROR'
          : status === 503 ? 'DEPENDENCY_UNAVAILABLE' : 'INTERNAL_ERROR';
    const rawMessage = typeof body === 'string'
      ? body
      : typeof body === 'object' && body && 'message' in body
        ? body.message
        : 'Request failed.';
    const message = Array.isArray(rawMessage) ? rawMessage.join('; ') : String(rawMessage);
    response.setHeader('X-Correlation-Id', correlationId);
    response.status(status).json({
      ...(typeof body === 'object' && body ? body : {}),
      statusCode: status,
      code,
      message,
      correlation_id: correlationId,
    });
  }
}
