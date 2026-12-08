import {
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  InternalServerErrorException,
  Logger,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { WebhooksService, type IngestResult } from './webhooks.service';
import type { MetaWebhookIngressRequest } from './meta-webhook-ingress';

/**
 * Deliberately unauthenticated — Meta calls this endpoint directly, so it
 * cannot go through SessionGuard/TenantRequiredGuard/PermissionGuard.
 * Integrity instead comes from the GET handshake's verify token and the
 * POST route's X-Hub-Signature-256 check.
 *
 * The POST is not behind RateLimitGuard. A per-IP business limiter ran before
 * signature verification and capped Meta's own signed deliveries (bursts of
 * SENT/DELIVERED/READ statuses from a handful of Meta egress addresses) at
 * 120/min. Abuse protection for this route is the ingress pipeline in
 * meta-webhook-ingress.ts, which runs before Nest: body-size cap, HMAC over
 * the raw bytes, and a strict budget for *failed* verifications only.
 */
@Controller('webhooks/meta/whatsapp')
export class WebhooksController {
  private static readonly logger = new Logger(WebhooksController.name);

  public constructor(private readonly webhooksService: WebhooksService) {}

  @Get()
  @Header('content-type', 'text/plain')
  public verify(
    @Query('hub.mode') mode: string | undefined,
    @Query('hub.verify_token') token: string | undefined,
    @Query('hub.challenge') challenge: string | undefined,
  ): string {
    try {
      return this.webhooksService.verifyChallenge(mode, token, challenge);
    } catch {
      throw new ForbiddenException('Webhook verification failed.');
    }
  }

  @Post()
  @HttpCode(200)
  public async ingest(@Req() req: MetaWebhookIngressRequest): Promise<IngestResult> {
    // Fail closed: reaching here without the ingress pipeline means the body
    // was not size-capped or verified before Nest parsed it. Refuse rather
    // than silently fall back to an unprotected path.
    if (req.metaWebhookSignatureVerified !== true || !req.rawBody) {
      WebhooksController.logger.error('Meta webhook POST reached the controller without ingress verification.');
      throw new InternalServerErrorException('Webhook ingress protection is not configured.');
    }
    const signature = req.headers['x-hub-signature-256'];
    const signatureHeader = Array.isArray(signature) ? signature[0] : signature;
    // ingest() verifies the signature again over the same bytes — cheap
    // defence in depth that keeps the service safe on its own.
    return this.webhooksService.ingest(req.rawBody, signatureHeader);
  }
}
