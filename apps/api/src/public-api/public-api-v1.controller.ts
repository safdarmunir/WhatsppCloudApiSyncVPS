import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Post, Query, Req, Res, UseFilters, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import {
  publicListContactsQuerySchema,
  publicListConversationsQuerySchema,
  publicSendTemplateSchema,
  publicSendTextSchema,
} from '@cloudvision/shared';
import type { z, ZodTypeAny } from 'zod';
import { ApiKeyGuard, PublicApiError, RequireApiScope, type RequestWithApiClient } from './api-key.guard';
import { PublicApiExceptionFilter } from './public-api-exception.filter';
import { PublicApiService } from './public-api.service';

function parse<S extends ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value ?? {});
  if (!parsed.success) {
    throw new PublicApiError(HttpStatus.BAD_REQUEST, 'validation_error', 'The request is invalid.', {
      issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    });
  }
  return parsed.data;
}

/**
 * CloudVision public REST API, version 1. Called directly on the API hostname
 * with an API key (never through the web app's /api/backend BFF). See
 * docs/PUBLIC_API_V1.md for the contract.
 */
@Controller('v1')
@UseGuards(ApiKeyGuard)
@UseFilters(PublicApiExceptionFilter)
export class PublicApiV1Controller {
  public constructor(private readonly publicApi: PublicApiService) {}

  @Post('messages/text')
  @HttpCode(200)
  @RequireApiScope('messages:send')
  public async sendText(
    @Req() req: RequestWithApiClient,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const result = await this.publicApi.sendText(req.apiClient!, parse(publicSendTextSchema, body), idempotencyKey);
    if (result.replayed) res.setHeader('Idempotent-Replayed', 'true');
    return { data: result.message };
  }

  @Post('messages/template')
  @HttpCode(200)
  @RequireApiScope('templates:send')
  public async sendTemplate(
    @Req() req: RequestWithApiClient,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const result = await this.publicApi.sendTemplate(req.apiClient!, parse(publicSendTemplateSchema, body), idempotencyKey);
    if (result.replayed) res.setHeader('Idempotent-Replayed', 'true');
    return { data: result.message };
  }

  @Get('contacts')
  @RequireApiScope('contacts:read')
  public async listContacts(@Req() req: RequestWithApiClient, @Query() query: unknown) {
    return this.publicApi.listContacts(req.apiClient!, parse(publicListContactsQuerySchema, query));
  }

  @Get('conversations')
  @RequireApiScope('conversations:read')
  public async listConversations(@Req() req: RequestWithApiClient, @Query() query: unknown) {
    return this.publicApi.listConversations(req.apiClient!, parse(publicListConversationsQuerySchema, query));
  }
}
