import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { REQUEST_ID_HEADER } from '../common/logging/request-logging.middleware';

const DEFAULT_CODES: Record<number, string> = {
  400: 'validation_error',
  401: 'invalid_api_key',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  413: 'payload_too_large',
  422: 'unprocessable',
  429: 'rate_limited',
};

/**
 * Renders every /v1 error as
 *
 *     { "error": { "code": "...", "message": "...", "requestId": "...", "details"?: {...} } }
 *
 * Unexpected errors become a generic 500 — never a stack trace, a database
 * message or anything from the request (including the Authorization header).
 */
@Catch()
export class PublicApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(PublicApiExceptionFilter.name);

  public catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const requestId = res.getHeader(REQUEST_ID_HEADER);

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = 'internal_error';
    let message = 'An unexpected error occurred.';
    let details: unknown;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      const payload = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
      code = typeof payload.code === 'string' ? payload.code : (DEFAULT_CODES[status] ?? (status >= 500 ? 'internal_error' : 'error'));
      const rawMessage = typeof body === 'string' ? body : payload.message;
      message = Array.isArray(rawMessage) ? rawMessage.join(' ') : typeof rawMessage === 'string' ? rawMessage : exception.message;
      details = payload.details;
      if (status >= 500) message = 'An unexpected error occurred.';
    } else {
      this.logger.error(`Unhandled public API error: ${exception instanceof Error ? exception.name : typeof exception}`);
    }

    res.status(status).json({
      error: {
        code,
        message,
        ...(typeof requestId === 'string' ? { requestId } : {}),
        ...(details ? { details } : {}),
      },
    });
  }
}
