'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { Alert, Button, Card, CardContent, CardHeader, CardTitle, Input, Label } from '@cloudvision/ui';
import type { TeamMemberSummary, WorkspaceSummary } from '@cloudvision/shared';
import { E164_REGEX } from '@/lib/phone';

export interface CreateMemberFormProps {
  workspaces: WorkspaceSummary[];
  currentCompanyId: string;
}

/**
 * A small, curated list rather than a full ISO-3166 dataset — this app has
 * no existing country-picker component or dependency to build on (see the
 * Step 7 plan), so this stays intentionally minimal, matching the
 * codebase's preference for small hand-built controls. The selected code
 * is prefixed onto the local number and validated as one E.164 string —
 * the actual constraint enforced everywhere else in this app.
 */
const DIAL_CODES = [
  { code: '+92', label: 'Pakistan (+92)' },
  { code: '+1', label: 'United States / Canada (+1)' },
  { code: '+44', label: 'United Kingdom (+44)' },
  { code: '+971', label: 'United Arab Emirates (+971)' },
  { code: '+966', label: 'Saudi Arabia (+966)' },
  { code: '+91', label: 'India (+91)' },
  { code: '+61', label: 'Australia (+61)' },
  { code: '+65', label: 'Singapore (+65)' },
  { code: '+49', label: 'Germany (+49)' },
  { code: '+33', label: 'France (+33)' },
] as const;

export function CreateMemberForm({ workspaces, currentCompanyId }: CreateMemberFormProps) {
  const router = useRouter();
  const [fullName, setFullName] = React.useState('');
  const [email, setEmail] = React.useState('');
  const [dialCode, setDialCode] = React.useState<string>(DIAL_CODES[0].code);
  const [localNumber, setLocalNumber] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [workspaceIds, setWorkspaceIds] = React.useState<string[]>(
    currentCompanyId ? [currentCompanyId] : [],
  );
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const trimmedLocalNumber = localNumber.trim().replace(/\D/g, '');
  const fullPhone = trimmedLocalNumber ? `${dialCode}${trimmedLocalNumber}` : '';
  const phoneValid = trimmedLocalNumber === '' || E164_REGEX.test(fullPhone);

  const canSubmit =
    fullName.trim().length > 0 &&
    /.+@.+\..+/.test(email) &&
    password.length >= 8 &&
    workspaceIds.length > 0 &&
    phoneValid &&
    !saving;

  function toggleWorkspace(companyId: string) {
    setWorkspaceIds((prev) =>
      prev.includes(companyId) ? prev.filter((id) => id !== companyId) : [...prev, companyId],
    );
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch('/api/backend/team/members', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: fullName.trim(),
          email: email.trim(),
          phone: trimmedLocalNumber ? fullPhone : undefined,
          password,
          workspaceIds,
        }),
      });
      const json = (await res.json().catch(() => null)) as { member?: TeamMemberSummary; message?: string } | null;
      if (!res.ok || !json?.member) {
        throw new Error(json?.message ?? 'Failed to create this team member.');
      }
      router.push('/team');
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create this team member.');
      setSaving(false);
    }
  }

  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <h2 className="text-xl font-semibold text-foreground">Create Member</h2>
      <Card>
        <CardHeader>
          <CardTitle>New team member</CardTitle>
        </CardHeader>
        <CardContent>
          <form className="space-y-4" onSubmit={handleSubmit}>
            {error ? <Alert>{error}</Alert> : null}

            <div className="space-y-1.5">
              <Label htmlFor="member-full-name">Full Name</Label>
              <Input
                id="member-full-name"
                autoComplete="off"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                required
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="member-email">Email</Label>
              <Input
                id="member-email"
                type="email"
                autoComplete="off"
                placeholder="jane@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="member-phone">Mobile Number (optional)</Label>
              <div className="flex gap-2">
                <select
                  id="member-phone-country"
                  aria-label="Country code"
                  className="flex h-9 w-44 shrink-0 rounded-md border border-border bg-background px-3 text-sm shadow-sm"
                  value={dialCode}
                  onChange={(e) => setDialCode(e.target.value)}
                >
                  {DIAL_CODES.map((entry) => (
                    <option key={entry.code} value={entry.code}>
                      {entry.label}
                    </option>
                  ))}
                </select>
                <Input
                  id="member-phone"
                  autoComplete="off"
                  placeholder="3001234567"
                  value={localNumber}
                  onChange={(e) => setLocalNumber(e.target.value)}
                  className="flex-1"
                />
              </div>
              {!phoneValid ? (
                <p className="text-xs text-destructive">Enter a valid phone number for the selected country.</p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="member-password">Password</Label>
              <Input
                id="member-password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={8}
              />
              <p className="text-xs text-muted-foreground">At least 8 characters.</p>
            </div>

            <div className="space-y-1.5">
              <Label>Workspaces</Label>
              {workspaces.length === 0 ? (
                <p className="text-xs text-muted-foreground">No workspaces available.</p>
              ) : (
                <div className="space-y-1 rounded-md border border-border p-2">
                  {workspaces.map((workspace) => (
                    <label key={workspace.companyId} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={workspaceIds.includes(workspace.companyId)}
                        onChange={() => toggleWorkspace(workspace.companyId)}
                      />
                      {workspace.companyName}
                    </label>
                  ))}
                </div>
              )}
              {workspaceIds.length === 0 ? (
                <p className="text-xs text-destructive">Select at least one workspace.</p>
              ) : null}
            </div>

            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => router.push('/team')} disabled={saving}>
                Cancel
              </Button>
              <Button type="submit" disabled={!canSubmit}>
                {saving ? 'Creating…' : 'Create Member'}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
