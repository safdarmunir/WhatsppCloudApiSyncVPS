import Link from 'next/link';
import { Plug } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';

/**
 * Shown on Inbox, Contacts, and Templates when the workspace is approved
 * but has no WhatsApp connection yet (see rule 13 of the Milestone 2 spec)
 * — Dashboard, Team, Billing, and Settings remain fully accessible
 * regardless of connection state; only these three messaging-adjacent
 * pages show this instead of their normal content.
 */
export function ConnectWhatsAppFirst({ description }: { description: string }) {
  return (
    <EmptyState
      icon={<Plug className="h-8 w-8" />}
      title="Connect WhatsApp first"
      description={description}
      action={
        <Link
          href="/settings/integrations/whatsapp"
          className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
        >
          Connect with Meta
        </Link>
      }
    />
  );
}
