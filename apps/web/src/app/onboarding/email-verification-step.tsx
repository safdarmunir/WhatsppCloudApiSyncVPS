'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { Alert, Button, Card, CardContent, CardDescription, CardHeader, CardTitle } from '@cloudvision/ui';

// Next.js inlines process.env.NODE_ENV at build time for both server and
// client bundles — this is the standard, safe way to gate dev-only UI (no
// env var is ever sent to the browser). The dev-verify endpoint itself is
// independently disabled in production (see AuthController.verifyEmailDev)
// — this is defense in depth so the button is never even shown, let alone
// clicked into a dead-end 404.
const isProduction = process.env.NODE_ENV === 'production';

export function EmailVerificationStep({ email }: { email: string }) {
  const router = useRouter();
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function handleDevVerify() {
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch('/api/backend/auth/verify-email/dev', { method: 'POST' });
      if (!res.ok) {
        setError('Email verification is not available in this environment.');
        return;
      }
      router.refresh();
    } catch {
      setError('Unable to reach the server. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Verify your email</CardTitle>
        <CardDescription>
          We sent a verification link to <span className="font-medium text-foreground">{email}</span>.
          Click it to continue setting up your workspace.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {error ? <Alert>{error}</Alert> : null}
        {isProduction ? (
          <p className="text-sm text-muted-foreground">
            We&apos;re finishing verification for your account — this will be completed shortly.
          </p>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              No email provider is configured for this environment yet. In development, you can
              confirm your own account directly.
            </p>
            <Button type="button" onClick={handleDevVerify} disabled={submitting}>
              {submitting ? 'Verifying…' : "I've verified my email (dev only)"}
            </Button>
          </>
        )}
      </CardContent>
    </Card>
  );
}
