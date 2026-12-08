import { Injectable } from '@nestjs/common';
import type { EmailProvider, SendVerificationEmailParams } from './email-provider';

/**
 * EMAIL_VERIFICATION_MODE=manual (the default). Sends nothing — this is the
 * currently supported production path: a workspace reaches PLAN_SELECTION
 * and PENDING_APPROVAL with emailVerifiedAt still null, and a SUPER_ADMIN
 * verifies (or approval atomically verifies) instead of a link ever being
 * emailed. See onboarding.service.ts's computeStep for the corresponding
 * "skip the email gate in manual mode" logic.
 */
@Injectable()
export class ManualEmailProvider implements EmailProvider {
  public readonly mode = 'manual' as const;

  public async sendVerificationEmail(_params: SendVerificationEmailParams): Promise<void> {
    // Intentional no-op.
  }
}
