'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { Alert, Button, Input, Label, Textarea } from '@cloudvision/ui';
import { emptyAutomationGraph, type AutomationDetail } from '@cloudvision/shared/automations';

/**
 * Creating an automation only needs a name: the graph is built afterwards in
 * the builder, which is where every structural rule is shown.
 */
export function NewAutomationClient() {
  const router = useRouter();
  const [name, setName] = React.useState('');
  const [description, setDescription] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  async function create(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/backend/automations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          description: description.trim() || null,
          graph: emptyAutomationGraph(),
        }),
      });
      const json = (await res.json().catch(() => null)) as { automation?: AutomationDetail; message?: string } | null;
      if (!res.ok || !json?.automation) throw new Error(json?.message ?? 'The automation could not be created.');
      router.push(`/automations/${json.automation.id}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The automation could not be created.');
      setBusy(false);
    }
  }

  return (
    <form className="max-w-lg space-y-4" onSubmit={(event) => void create(event)}>
      <div>
        <h2 className="text-xl font-semibold text-foreground">New automation</h2>
        <p className="text-sm text-muted-foreground">
          Give it a name, then design the flow. It stays a draft — and costs nothing against your plan — until you
          activate it.
        </p>
      </div>

      {error ? <Alert>{error}</Alert> : null}

      <div>
        <Label htmlFor="name">Name</Label>
        <Input
          id="name"
          value={name}
          required
          maxLength={120}
          placeholder="Keyword Pricing"
          onChange={(event) => setName(event.target.value)}
        />
      </div>
      <div>
        <Label htmlFor="description">Description (optional)</Label>
        <Textarea
          id="description"
          rows={3}
          value={description}
          maxLength={500}
          placeholder="Replies with the price list when someone asks about pricing."
          onChange={(event) => setDescription(event.target.value)}
        />
      </div>

      <Button type="submit" disabled={busy || name.trim().length === 0}>
        Create draft
      </Button>
    </form>
  );
}
