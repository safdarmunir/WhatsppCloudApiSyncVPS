import { Injectable, Logger } from '@nestjs/common';
import type { EmailProvider, SendVerificationEmailParams } from './email-provider';

/**
 * EMAIL_VERIFICATION_MODE=smtp — forward-compatible placeholder for a real
 * transport (e.g. nodemailer against an SMTP relay). No SMTP library is
 * wired in yet, per instruction not to integrate a real provider until one
 * is actually needed; this deliberately never throws (a signup must never
 * fail just because email delivery isn't implemented yet) — it logs a
 * warning and no-ops instead, exactly like ManualEmailProvider. Switch
 * EMAIL_VERIFICATION_MODE to 'smtp' only once a real transport replaces the
 * body of sendVerificationEmail below.
 */
@Injectable()
export class SmtpEmailProvider implements EmailProvider {
  private readonly logger = new Logger(SmtpEmailProvider.name);
  public readonly mode = 'smtp' as const;

  public async sendVerificationEmail(params: SendVerificationEmailParams): Promise<void> {
    this.logger.warn(
      `SMTP email delivery is not yet integrated — no verification email was sent to ${params.to}. ` +
        'Set EMAIL_VERIFICATION_MODE=manual, or implement a real transport in SmtpEmailProvider.',
    );
  }
}
