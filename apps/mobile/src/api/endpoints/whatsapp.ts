import type { WhatsAppConnectionSummary } from '@cloudvision/shared/whatsapp-connection';
import { apiRequest } from '../client';

/**
 * The only WhatsApp-connection route in mobile scope. Meta Embedded Signup
 * and manual setup/reconnect all stay web-only (see WebPortalButton on the
 * WhatsApp connection screen linking to /settings/integrations/whatsapp).
 */
export function getConnection(): Promise<{ connection: WhatsAppConnectionSummary }> {
  return apiRequest<{ connection: WhatsAppConnectionSummary }>('/whatsapp/connection');
}
