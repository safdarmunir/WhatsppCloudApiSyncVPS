'use client';

import * as React from 'react';
import { Search, X } from 'lucide-react';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Textarea,
} from '@cloudvision/ui';
import type { ContactSummary, ConversationSummary, MessageSummary, TemplateSummary } from '@cloudvision/shared';
import { parseTemplateRequirements } from '@/lib/template-requirements';
import { isValidE164, normalizeE164Input } from '@/lib/phone';

export interface NewMessageDialogProps {
  canSendTemplate: boolean;
  canSendFreeform: boolean;
  /** Called with the conversation id to select once the send succeeds. */
  onSent: (conversationId: string) => void;
  onClose: () => void;
}

type Mode = 'template' | 'freeform';
type SendState = { kind: 'idle' } | { kind: 'error'; message: string };

async function callApi<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`/api/backend${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
  if (!res.ok) throw new Error(json?.message ?? 'Request failed.');
  return json as T;
}

export function NewMessageDialog({ canSendTemplate, canSendFreeform, onSent, onClose }: NewMessageDialogProps) {
  const [mode, setMode] = React.useState<Mode>(canSendTemplate ? 'template' : 'freeform');

  const [contactQuery, setContactQuery] = React.useState('');
  const [contactResults, setContactResults] = React.useState<ContactSummary[]>([]);
  const [selectedContact, setSelectedContact] = React.useState<ContactSummary | null>(null);
  const [newNumber, setNewNumber] = React.useState('');
  const [newName, setNewName] = React.useState('');
  const [numberTouched, setNumberTouched] = React.useState(false);

  // Normalizing is display/validation-only — the raw `newNumber` state (what
  // the user actually typed or pasted) is never rewritten out from under
  // them, so a partial or mid-edit value is never silently "completed",
  // auto-submitted, or otherwise treated as final while they're still typing.
  const normalizedNewNumber = normalizeE164Input(newNumber);
  const to = selectedContact ? `+${selectedContact.waId}` : normalizedNewNumber;
  const windowOpen = selectedContact?.customerServiceWindowOpen ?? false;

  const numberDigitCount = newNumber.replace(/\D/g, '').length;
  // "Invalid" (too many digits — can only get worse) is flagged immediately;
  // "incomplete" (too few digits — might still become valid) is only
  // flagged once the user leaves the field or the whole dialog attempts a
  // submit, never on every keystroke of a still-in-progress number.
  const numberTooLong = numberDigitCount > 15;
  const showNumberError =
    newNumber.trim().length > 0 && !isValidE164(normalizedNewNumber) && (numberTouched || numberTooLong);
  const numberErrorMessage = numberTooLong
    ? 'That number has too many digits for a valid WhatsApp number.'
    : 'Enter a complete WhatsApp number, e.g. 923001234567 or +923001234567.';

  React.useEffect(() => {
    if (!contactQuery.trim()) {
      setContactResults([]);
      return;
    }
    const handle = setTimeout(() => {
      void fetch(`/api/backend/contacts?search=${encodeURIComponent(contactQuery.trim())}&pageSize=8`)
        .then((res) => (res.ok ? res.json() : { contacts: [] }))
        .then((data: { contacts: ContactSummary[] }) => setContactResults(data.contacts));
    }, 300);
    return () => clearTimeout(handle);
  }, [contactQuery]);

  function selectContact(contact: ContactSummary) {
    setSelectedContact(contact);
    setContactQuery('');
    setContactResults([]);
    setNewNumber('');
    setNumberTouched(false);
  }

  function clearSelection() {
    setSelectedContact(null);
    setNewNumber('');
    setNewName('');
    setNumberTouched(false);
  }

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between">
        <CardTitle>New message</CardTitle>
        <Button type="button" variant="ghost" size="icon" onClick={onClose} aria-label="Close">
          <X className="h-4 w-4" />
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-1.5">
          <Label>Recipient</Label>
          {selectedContact ? (
            <div className="flex items-center justify-between rounded-md border border-border bg-muted/40 px-3 py-2 text-sm">
              <div>
                <span className="font-medium text-foreground">{selectedContact.displayName ?? to}</span>
                <span className="ml-2 font-mono text-muted-foreground">{to}</span>
                {windowOpen ? (
                  <Badge variant="success" className="ml-2">
                    Window open
                  </Badge>
                ) : (
                  <Badge variant="neutral" className="ml-2">
                    Window closed
                  </Badge>
                )}
              </div>
              <Button type="button" variant="ghost" size="sm" onClick={clearSelection}>
                Change
              </Button>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={contactQuery}
                  onChange={(event) => setContactQuery(event.target.value)}
                  placeholder="Search existing contacts…"
                  className="pl-9"
                  autoComplete="off"
                />
              </div>
              {contactResults.length > 0 ? (
                <div className="max-h-40 overflow-y-auto rounded-md border border-border">
                  {contactResults.map((contact) => (
                    <button
                      key={contact.id}
                      type="button"
                      onClick={() => selectContact(contact)}
                      className="flex w-full items-center justify-between px-3 py-2 text-left text-sm hover:bg-muted/50"
                    >
                      <span className="text-foreground">{contact.displayName ?? `+${contact.waId}`}</span>
                      <span className="font-mono text-xs text-muted-foreground">+{contact.waId}</span>
                    </button>
                  ))}
                </div>
              ) : null}
              <p className="text-xs text-muted-foreground">Or enter a new WhatsApp number:</p>
              <div className="grid gap-2 sm:grid-cols-2">
                <div>
                  <Input
                    id="new-message-number"
                    placeholder="923001234567"
                    autoComplete="off"
                    inputMode="tel"
                    value={newNumber}
                    onChange={(event) => setNewNumber(event.target.value)}
                    onBlur={() => setNumberTouched(true)}
                    aria-invalid={showNumberError}
                    aria-describedby={showNumberError ? 'new-message-number-error' : undefined}
                  />
                  {showNumberError ? (
                    <p id="new-message-number-error" className="mt-1 text-xs text-destructive">
                      {numberErrorMessage}
                    </p>
                  ) : null}
                </div>
                <Input
                  placeholder="Name (optional)"
                  autoComplete="off"
                  value={newName}
                  onChange={(event) => setNewName(event.target.value)}
                />
              </div>
            </div>
          )}
        </div>

        {canSendTemplate && canSendFreeform ? (
          <div className="flex gap-2">
            <Button type="button" size="sm" variant={mode === 'template' ? 'default' : 'outline'} onClick={() => setMode('template')}>
              Approved template
            </Button>
            <Button type="button" size="sm" variant={mode === 'freeform' ? 'default' : 'outline'} onClick={() => setMode('freeform')}>
              Free-form text
            </Button>
          </div>
        ) : null}

        {mode === 'freeform' && to && !windowOpen ? (
          <Alert>
            Free-form text requires this contact to have messaged you within the last 24 hours. Use an
            approved template to start the conversation instead.
          </Alert>
        ) : null}

        {mode === 'template' && canSendTemplate ? (
          <TemplateSendFields
            to={to}
            contactName={!selectedContact ? newName.trim() || undefined : undefined}
            disabled={!isValidE164(to)}
            onSent={onSent}
          />
        ) : null}

        {mode === 'freeform' && canSendFreeform ? (
          <FreeformSendFields
            to={to}
            contactName={!selectedContact ? newName.trim() || undefined : undefined}
            disabled={!isValidE164(to) || !windowOpen}
            onSent={onSent}
          />
        ) : null}
      </CardContent>
    </Card>
  );
}

interface TemplateSendFieldsProps {
  to: string;
  contactName: string | undefined;
  disabled: boolean;
  onSent: NewMessageDialogProps['onSent'];
}

function TemplateSendFields({ to, contactName, disabled, onSent }: TemplateSendFieldsProps) {
  const [templates, setTemplates] = React.useState<TemplateSummary[]>([]);
  const [selectedName, setSelectedName] = React.useState('');
  const [headerText, setHeaderText] = React.useState('');
  const [bodyParams, setBodyParams] = React.useState<string[]>([]);
  const [buttonParams, setButtonParams] = React.useState<Record<number, string>>({});
  const [sending, setSending] = React.useState(false);
  const [state, setState] = React.useState<SendState>({ kind: 'idle' });

  React.useEffect(() => {
    void fetch('/api/backend/templates')
      .then((res) => (res.ok ? res.json() : { templates: [] }))
      .then((data: { templates: TemplateSummary[] }) =>
        setTemplates(data.templates.filter((t) => t.status === 'APPROVED')),
      );
  }, []);

  const selected = templates.find((t) => t.name === selectedName) ?? null;
  const requirements = React.useMemo(
    () => (selected ? parseTemplateRequirements(selected.components) : { headerNeedsText: false, bodyParamCount: 0, buttonParams: [] }),
    [selected],
  );

  React.useEffect(() => {
    setBodyParams(Array.from({ length: requirements.bodyParamCount }, () => ''));
    setButtonParams({});
    setHeaderText('');
  }, [requirements.bodyParamCount, selectedName]);

  const bodyReady = bodyParams.every((v) => v.trim().length > 0);
  const headerReady = !requirements.headerNeedsText || headerText.trim().length > 0;
  const buttonsReady = requirements.buttonParams.every((btn) => (buttonParams[btn.index] ?? '').trim().length > 0);
  const canSubmit = !disabled && Boolean(selected) && bodyReady && headerReady && buttonsReady;

  async function handleSend() {
    if (!selected) return;
    setSending(true);
    setState({ kind: 'idle' });
    try {
      const result = await callApi<{ message: MessageSummary }>('/templates/send', {
        to,
        templateName: selected.name,
        language: selected.language,
        contactName,
        ...(requirements.headerNeedsText ? { headerParameter: headerText.trim() } : {}),
        ...(requirements.bodyParamCount > 0 ? { bodyParameters: bodyParams.map((p) => p.trim()) } : {}),
        ...(requirements.buttonParams.length > 0
          ? {
              buttonParameters: requirements.buttonParams.map((btn) => ({
                index: btn.index,
                type: 'url' as const,
                payload: (buttonParams[btn.index] ?? '').trim(),
              })),
            }
          : {}),
      });
      onSent(result.message.conversationId);
    } catch (error) {
      setState({ kind: 'error', message: error instanceof Error ? error.message : 'Send failed.' });
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="space-y-3">
      {state.kind === 'error' ? <Alert>{state.message}</Alert> : null}
      <div className="space-y-1.5">
        <Label htmlFor="new-message-template">Template</Label>
        <select
          id="new-message-template"
          className="flex h-9 w-full rounded-md border border-border bg-background px-3 text-sm shadow-sm"
          value={selectedName}
          onChange={(event) => setSelectedName(event.target.value)}
        >
          <option value="">Select a template…</option>
          {templates.map((template) => (
            <option key={`${template.name}:${template.language}`} value={template.name}>
              {template.name} ({template.language})
            </option>
          ))}
        </select>
        {templates.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No approved templates yet — sync templates from the Templates page.
          </p>
        ) : null}
      </div>

      {requirements.headerNeedsText ? (
        <div className="space-y-1.5">
          <Label htmlFor="new-message-header">Header text</Label>
          <Input id="new-message-header" autoComplete="off" value={headerText} onChange={(e) => setHeaderText(e.target.value)} />
        </div>
      ) : null}

      {bodyParams.map((value, index) => (
        <div className="space-y-1.5" key={index}>
          <Label htmlFor={`new-message-body-${index}`}>{`Body parameter {{${index + 1}}}`}</Label>
          <Input
            id={`new-message-body-${index}`}
            autoComplete="off"
            value={value}
            onChange={(event) => {
              const next = [...bodyParams];
              next[index] = event.target.value;
              setBodyParams(next);
            }}
          />
        </div>
      ))}

      {requirements.buttonParams.map((btn) => (
        <div className="space-y-1.5" key={btn.index}>
          <Label htmlFor={`new-message-button-${btn.index}`}>{btn.label}</Label>
          <Input
            id={`new-message-button-${btn.index}`}
            autoComplete="off"
            value={buttonParams[btn.index] ?? ''}
            onChange={(event) => setButtonParams((prev) => ({ ...prev, [btn.index]: event.target.value }))}
          />
        </div>
      ))}

      <CardFooter className="px-0 pb-0">
        <Button type="button" onClick={handleSend} disabled={!canSubmit || sending}>
          {sending ? 'Sending…' : 'Send template'}
        </Button>
      </CardFooter>
    </div>
  );
}

interface FreeformSendFieldsProps {
  to: string;
  contactName: string | undefined;
  disabled: boolean;
  onSent: NewMessageDialogProps['onSent'];
}

function FreeformSendFields({ to, contactName, disabled, onSent }: FreeformSendFieldsProps) {
  const [body, setBody] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const [state, setState] = React.useState<SendState>({ kind: 'idle' });

  const canSubmit = !disabled && body.trim().length > 0;

  async function handleSend() {
    setSending(true);
    setState({ kind: 'idle' });
    try {
      const result = await callApi<{ conversation: ConversationSummary; message: MessageSummary }>(
        '/inbox/messages',
        { to, contactName, body: body.trim() },
      );
      onSent(result.conversation.id);
      setBody('');
    } catch (error) {
      setState({ kind: 'error', message: error instanceof Error ? error.message : 'Send failed.' });
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="space-y-3">
      {state.kind === 'error' ? <Alert>{state.message}</Alert> : null}
      <div className="space-y-1.5">
        <Label htmlFor="new-message-body">Message</Label>
        <Textarea id="new-message-body" rows={3} value={body} onChange={(event) => setBody(event.target.value)} />
      </div>
      <CardFooter className="px-0 pb-0">
        <Button type="button" onClick={handleSend} disabled={!canSubmit || sending}>
          {sending ? 'Sending…' : 'Send message'}
        </Button>
      </CardFooter>
    </div>
  );
}
