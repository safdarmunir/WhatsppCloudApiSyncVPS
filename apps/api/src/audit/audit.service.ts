import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@cloudvision/database';
import { PrismaService } from '../prisma/prisma.service';

export interface RecordAuditEventInput {
  organizationId: string;
  companyId: string;
  actorUserId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  ipAddress?: string | null;
  metadata?: Record<string, unknown>;
}

export interface RecordPlatformEventInput {
  actorUserId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  ipAddress?: string | null;
  metadata?: Record<string, unknown>;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  public constructor(private readonly prisma: PrismaService) {}

  /**
   * Platform-level (non-tenant) audit trail for SUPER_ADMIN operations.
   *
   * AuditEvent is tenant-scoped by schema (composite FK to Company), so a
   * platform action has nowhere to live there. Rather than weaken that
   * constraint — the thing that makes the audit log tenant-safe — these are
   * emitted to the application log with a stable event name. A dedicated
   * platform-audit table is a reasonable follow-up if these need querying.
   */
  public async recordPlatformEvent(input: RecordPlatformEventInput): Promise<void> {
    this.logger.warn(
      `platform-audit action=${input.action} actor=${input.actorUserId ?? 'unknown'} ` +
        `entity=${input.entityType}${input.entityId ? `/${input.entityId}` : ''} ip=${input.ipAddress ?? 'unknown'}`,
    );
  }

  public async record(input: RecordAuditEventInput): Promise<void> {
    await this.prisma.auditEvent.create({
      data: {
        organizationId: input.organizationId,
        companyId: input.companyId,
        actorUserId: input.actorUserId ?? null,
        action: input.action,
        entityType: input.entityType,
        entityId: input.entityId ?? null,
        ipAddress: input.ipAddress ?? null,
        metadata: (input.metadata ?? {}) as Prisma.InputJsonValue,
      },
    });
  }
}
