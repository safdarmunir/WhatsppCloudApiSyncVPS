/**
 * Thin, injectable abstraction over "how account-verification email gets
 * delivered" — kept as an interface + token (mirrors META_GRAPH_CLIENT in
 * ../whatsapp/meta-graph-client.ts) so the concrete implementation is
 * swappable per environment via EMAIL_VERIFICATION_MODE, and so tests can
 * substitute a fake. No real provider is integrated yet: ManualEmailProvider
 * is a deliberate no-op (the supported production path today — a
 * SUPER_ADMIN verifies/approves by hand, see AdminService.approveWorkspace),
 * and SmtpEmailProvider is a forward-compatible stub for when one is added.
 */
export interface SendVerificationEmailParams {
  to: string;
  displayName?: string | null;
}

export interface EmailProvider {
  readonly mode: 'manual' | 'smtp';
  sendVerificationEmail(params: SendVerificationEmailParams): Promise<void>;
}

export const EMAIL_PROVIDER = Symbol('EMAIL_PROVIDER');
