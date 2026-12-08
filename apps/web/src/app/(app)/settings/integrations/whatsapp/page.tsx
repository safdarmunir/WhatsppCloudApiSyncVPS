import { Building2, PhoneOff } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';
import {
  hasPermission,
  PERMISSIONS,
  type EmbeddedSignupAvailability,
  type WhatsAppConnectionSummary,
} from '@cloudvision/shared';
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { ConnectWithMetaCard } from '@/components/whatsapp/connect-with-meta-card';
import { ManualSetupForm } from '@/components/whatsapp/manual-setup-form';
import { ReadOnlyConnectionStatus } from '@/components/whatsapp/connection-status';

export default async function WhatsAppIntegrationPage() {
  await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;

  if (!tenant) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Choose a workspace from the sidebar to manage its WhatsApp connection."
      />
    );
  }

  // Computed server-side, from the session's real tenant role — never a
  // client-side check, so it cannot be bypassed by editing browser state.
  const canManage = hasPermission(tenant.role, PERMISSIONS.WHATSAPP_MANUAL_SETUP);

  const [connectionRes, availabilityRes] = await Promise.all([
    serverApiFetch('/whatsapp/connection'),
    serverApiFetch('/whatsapp/connection/embedded-signup'),
  ]);

  const connectionData = connectionRes.ok
    ? ((await connectionRes.json()) as { connection: WhatsAppConnectionSummary | null })
    : { connection: null };
  const connection = connectionData.connection;

  const availability: EmbeddedSignupAvailability = availabilityRes.ok
    ? ((await availabilityRes.json()) as EmbeddedSignupAvailability)
    : { available: false, message: 'Unable to determine Embedded Signup availability right now.' };

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-foreground">WhatsApp Integration</h2>
        <p className="text-sm text-muted-foreground">
          {canManage
            ? `Connect a WhatsApp Business number for ${tenant.companyName}.`
            : `WhatsApp connection status for ${tenant.companyName}.`}
        </p>
      </div>

      {canManage ? (
        <>
          <div className="rounded-xl border border-dashed border-border bg-muted/20 p-4 text-sm text-muted-foreground">
            <p className="font-medium text-foreground">For Meta reviewers</p>
            <ol className="mt-2 list-decimal space-y-1 pl-5">
              <li>
                Click <span className="font-medium text-foreground">Connect with Meta</span> below —
                it opens Meta&apos;s hosted WhatsApp onboarding flow in a popup window.
              </li>
              <li>Log in, and select or create the WhatsApp Business Account to connect.</li>
              <li>
                Complete the flow in the popup. When it finishes, the popup closes automatically and
                this page updates to show the connected phone number.
              </li>
              <li>
                Behind the scenes: CloudVision reads the WABA ID and phone number from the
                completion event, then automatically registers the phone number with the WhatsApp
                Cloud API, subscribes to WhatsApp webhooks for that account, and verifies the
                connection — entirely server-side, with encrypted credentials at rest. You never
                enter an access token, webhook verify token, or two-step-verification PIN; nothing
                is displayed or logged in plaintext.
              </li>
            </ol>
            <p className="mt-2">
              If the popup is blocked, allow popups for this site and click the button again.
              Closing the popup before finishing safely cancels the attempt — your existing
              connection (if any) is never changed unless the flow completes successfully. If a
              step fails, the exact reason is shown and you can retry.
            </p>
          </div>

          <ConnectWithMetaCard availability={availability} connection={connection} />

          <details className="group rounded-xl border border-border">
            <summary className="cursor-pointer select-none rounded-xl px-4 py-3 text-sm font-medium text-foreground marker:content-none">
              <span className="text-muted-foreground">Advanced →</span> Manual Connection
            </summary>
            <div className="border-t border-border p-4">
              <p className="mb-4 text-sm text-muted-foreground">
                Fallback only — most workspaces should use{' '}
                <span className="font-medium text-foreground">Connect with Meta</span> above, which
                sets everything up automatically. Use manual connection only if you already have
                your own WhatsApp Cloud API access token and webhook verify token.
              </p>
              <ManualSetupForm initialConnection={connection} />
            </div>
          </details>
        </>
      ) : connection ? (
        <ReadOnlyConnectionStatus connection={connection} />
      ) : (
        <EmptyState
          icon={<PhoneOff className="h-8 w-8" />}
          title="WhatsApp is not connected for this workspace."
          description="Ask your workspace administrator to connect it."
        />
      )}
    </div>
  );
}
