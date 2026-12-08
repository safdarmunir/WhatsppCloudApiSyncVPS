import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle } from '@cloudvision/ui';
import type { WhatsAppConnectionSummary } from '@cloudvision/shared';

export interface ReadOnlyConnectionStatusProps {
  connection: WhatsAppConnectionSummary;
}

function statusBadgeVariant(status: WhatsAppConnectionSummary['status']): 'success' | 'danger' | 'warning' {
  if (status === 'CONNECTED') return 'success';
  if (status === 'ERROR' || status === 'SUBSCRIPTION_FAILED' || status === 'TOKEN_EXPIRED') return 'danger';
  return 'warning';
}

/**
 * Team-member view (no WHATSAPP_MANUAL_SETUP permission) — read-only, no
 * setup/reconnect/credential controls of any kind. Purely presentational,
 * so this stays a Server Component like its caller; no 'use client' needed.
 */
export function ReadOnlyConnectionStatus({ connection }: ReadOnlyConnectionStatusProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          WhatsApp Connection
          <Badge variant={statusBadgeVariant(connection.status)}>{connection.status.replace(/_/g, ' ')}</Badge>
        </CardTitle>
        <CardDescription>
          This workspace&apos;s WhatsApp connection is configured and managed by a workspace
          administrator.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-1 text-sm">
        {connection.displayPhoneNumber ? (
          <p>
            <span className="text-muted-foreground">Number: </span>
            <span className="text-foreground">{connection.displayPhoneNumber}</span>
          </p>
        ) : null}
        {connection.verifiedDisplayName ? (
          <p>
            <span className="text-muted-foreground">Business name: </span>
            <span className="text-foreground">{connection.verifiedDisplayName}</span>
          </p>
        ) : null}
        <p className="pt-2 text-xs text-muted-foreground">
          Contact a Company Admin or Organization Owner if this connection needs to be changed.
        </p>
      </CardContent>
    </Card>
  );
}
