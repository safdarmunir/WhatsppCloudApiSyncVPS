import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import {
  PERMISSIONS,
  RECEIPT_MAX_BYTES,
  submitPaymentProofSchema,
  type RequestActor,
} from '@cloudvision/shared';
import { SessionGuard, type RequestWithActor } from '../common/session.guard';
import { TenantRequiredGuard } from '../common/tenant-required.guard';
import { PermissionGuard } from '../common/permission.guard';
import { RequirePermission } from '../common/permission.decorator';
import { CurrentActor } from '../common/current-actor.decorator';
import { RateLimit, RateLimitGuard } from '../common/rate-limit.guard';
import { AuditService } from '../audit/audit.service';
import { BillingService } from './billing.service';

/**
 * Same shape inbox.controller.ts uses for multipart uploads, rather than
 * pulling in `@types/multer` for one field.
 */
interface UploadedMulterFile {
  buffer: Buffer;
  mimetype: string;
  originalname: string;
  size: number;
}

/**
 * The customer's own billing surface.
 *
 * Deliberately has no route that can change a payment's status or activate a
 * subscription — approval lives on the SUPER_ADMIN controller. Notably
 * absent here: WorkspaceApprovedGuard. This is one of the few areas a
 * not-yet-approved workspace *must* reach, since paying is how it gets
 * approved.
 */
@Controller('billing')
@UseGuards(SessionGuard, TenantRequiredGuard, PermissionGuard, RateLimitGuard)
export class BillingController {
  public constructor(
    private readonly billing: BillingService,
    private readonly audit: AuditService,
  ) {}

  /** Billing state, latest submission and where to pay. */
  @Get('overview')
  @RequirePermission(PERMISSIONS.BILLING_VIEW)
  public async overview(@CurrentActor() actor: RequestActor) {
    const tenant = actor.tenant!;
    const overview = await this.billing.getOverview(tenant.organizationId, tenant.companyId);
    return { overview };
  }

  @Get('payments')
  @RequirePermission(PERMISSIONS.BILLING_VIEW)
  public async history(@CurrentActor() actor: RequestActor) {
    const tenant = actor.tenant!;
    const submissions = await this.billing.listForWorkspace(
      tenant.organizationId,
      tenant.companyId,
    );
    return { submissions };
  }

  /**
   * Submit manual payment proof. Always creates a PENDING record — there is
   * no request a customer can make that activates their own workspace.
   */
  @Post('payment-proof')
  @RequirePermission(PERMISSIONS.BILLING_MANAGE)
  @RateLimit({ points: 10, durationSeconds: 300, keyPrefix: 'billing.proof' })
  @UseInterceptors(FileInterceptor('receipt', { limits: { fileSize: RECEIPT_MAX_BYTES } }))
  public async submitProof(
    @UploadedFile() file: UploadedMulterFile | undefined,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    if (!file) {
      throw new BadRequestException('Attach your payment receipt before submitting.');
    }
    const parsed = submitPaymentProofSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;

    const submission = await this.billing.submitProof({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      submittedByUserId: actor.identity.userId,
      input: parsed.data,
      receipt: { buffer: file.buffer, mimeType: file.mimetype, originalName: file.originalname },
    });

    await this.audit.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'billing.payment_proof_submitted',
      entityType: 'payment_submission',
      entityId: submission.id,
      ipAddress: req.ip,
      // Never the receipt bytes — just what was claimed.
      metadata: {
        planCode: submission.planCode,
        amount: submission.amount,
        method: submission.method,
        referenceId: submission.referenceId,
      },
    });

    return { submission };
  }

  /**
   * The workspace's own receipt. Scoped by (organization, company, id) in
   * the service, so another tenant's id cannot resolve here — the id being
   * unguessable is not what protects it.
   */
  @Get('payments/:submissionId/receipt')
  @RequirePermission(PERMISSIONS.BILLING_VIEW)
  public async receipt(
    @Param('submissionId', new ParseUUIDPipe()) submissionId: string,
    @CurrentActor() actor: RequestActor,
    @Res() res: Response,
  ) {
    const tenant = actor.tenant!;
    const receipt = await this.billing.getReceiptForWorkspace(
      tenant.organizationId,
      tenant.companyId,
      submissionId,
    );
    sendReceipt(res, receipt);
  }
}

/**
 * Serves receipt bytes inline. `Content-Disposition` carries the stored
 * filename, and nosniff stops a browser second-guessing the vetted content
 * type.
 */
export function sendReceipt(
  res: Response,
  receipt: { data: Buffer; mimeType: string; filename: string },
): void {
  res.setHeader('Content-Type', receipt.mimeType);
  res.setHeader('Content-Length', String(receipt.data.byteLength));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `inline; filename="${receipt.filename.replace(/"/g, '')}"`);
  // Private: a receipt must never be cached by a shared proxy.
  res.setHeader('Cache-Control', 'private, no-store');
  res.end(receipt.data);
}
