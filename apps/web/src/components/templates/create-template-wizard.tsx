'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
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
import type { TemplateSummary, WhatsAppConnectionSummary } from '@cloudvision/shared';
import {
  extractSequentialVariableNumbers,
  isValidTemplateName,
  validateBodyStep,
  validateButtonsStep,
  validateHeaderStep,
  validateTemplateDraft,
  type TemplateButtonDraft,
  type TemplateButtonTypeDraft,
  type TemplateCategoryDraft,
  type TemplateHeaderTypeDraft,
} from '@/lib/template-validation';
import { TemplatePreview } from './template-preview';

/**
 * Deliberately web-local, not imported as a runtime value from
 * @cloudvision/shared — see CONTACT_VARIABLE_FIELDS in
 * whatsapp-campaign-wizard.tsx for the same documented convention. Must
 * stay byte-for-byte identical to TEMPLATE_CATEGORIES/TEMPLATE_HEADER_TYPES/
 * TEMPLATE_BUTTON_TYPES in packages/shared/src/messaging.ts.
 */
const TEMPLATE_CATEGORIES: readonly TemplateCategoryDraft[] = ['MARKETING', 'UTILITY', 'AUTHENTICATION'];
const TEMPLATE_HEADER_TYPES: readonly TemplateHeaderTypeDraft[] = ['NONE', 'TEXT', 'IMAGE', 'VIDEO', 'DOCUMENT', 'LOCATION'];
const TEMPLATE_BUTTON_TYPES: readonly TemplateButtonTypeDraft[] = ['QUICK_REPLY', 'URL', 'PHONE_NUMBER', 'COPY_CODE'];

const HEADER_TYPE_LABELS: Record<TemplateHeaderTypeDraft, string> = {
  NONE: 'No header',
  TEXT: 'Text',
  IMAGE: 'Image',
  VIDEO: 'Video',
  DOCUMENT: 'Document',
  LOCATION: 'Location',
};
const HEADER_TYPE_DESCRIPTIONS: Record<TemplateHeaderTypeDraft, string> = {
  NONE: 'Plain text template with no header.',
  TEXT: 'A short bold line above the body — supports one variable.',
  IMAGE: 'Photo header.',
  VIDEO: 'Video header.',
  DOCUMENT: 'PDF or file header.',
  LOCATION: 'Shares a pinned location — supported by Meta only for some template configurations.',
};
const BUTTON_TYPE_LABELS: Record<TemplateButtonTypeDraft, string> = {
  QUICK_REPLY: 'Quick reply',
  URL: 'Visit website',
  PHONE_NUMBER: 'Call phone',
  COPY_CODE: 'Copy offer code',
};

type Step = 'connection' | 'type' | 'details' | 'content' | 'buttons' | 'preview';
const STEP_ORDER: Step[] = ['connection', 'type', 'details', 'content', 'buttons', 'preview'];
const STEP_LABELS: Record<Step, string> = {
  connection: 'Connection',
  type: 'Template type',
  details: 'Name, category & language',
  content: 'Header, body & footer',
  buttons: 'Buttons',
  preview: 'Preview & submit',
};

async function callApi<T>(path: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/backend${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
  if (!res.ok) throw new Error(json?.message ?? 'Request failed.');
  return json as T;
}

export interface CreateTemplateWizardProps {
  connection: WhatsAppConnectionSummary | null;
}

export function CreateTemplateWizard({ connection }: CreateTemplateWizardProps) {
  const router = useRouter();
  const [step, setStep] = React.useState<Step>('connection');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const [headerType, setHeaderType] = React.useState<TemplateHeaderTypeDraft>('NONE');
  const [name, setName] = React.useState('');
  const [category, setCategory] = React.useState<TemplateCategoryDraft>('MARKETING');
  const [language, setLanguage] = React.useState('en_US');
  const [headerText, setHeaderText] = React.useState('');
  const [headerExampleUrl, setHeaderExampleUrl] = React.useState('');
  const [bodyText, setBodyText] = React.useState('');
  const [bodyExamples, setBodyExamples] = React.useState<string[]>([]);
  const [footerText, setFooterText] = React.useState('');
  const [buttons, setButtons] = React.useState<TemplateButtonDraft[]>([]);

  const bodyVariables = React.useMemo(() => extractSequentialVariableNumbers(bodyText), [bodyText]);

  // Keeps bodyExamples sized to the number of distinct {{n}} variables
  // currently in the body text, preserving already-typed values.
  React.useEffect(() => {
    setBodyExamples((prev) => Array.from({ length: bodyVariables.length }, (_, i) => prev[i] ?? ''));
  }, [bodyVariables.length]);

  // If the category no longer allows a footer/header/certain buttons (e.g.
  // switching to AUTHENTICATION), clear what's no longer valid rather than
  // silently submitting stale values the server would reject anyway.
  React.useEffect(() => {
    if (category === 'AUTHENTICATION') {
      setHeaderType('NONE');
      setFooterText('');
      setButtons((prev) => prev.filter((b) => b.type === 'COPY_CODE').slice(0, 1));
    }
  }, [category]);

  const previewBodyText = React.useMemo(() => {
    let text = bodyText;
    bodyVariables.forEach((variableNumber, index) => {
      const value = bodyExamples[index];
      if (value) text = text.replace(new RegExp(`\\{\\{\\s*${variableNumber}\\s*\\}\\}`, 'g'), value);
    });
    return text;
  }, [bodyText, bodyExamples, bodyVariables]);

  const buttonErrors = React.useMemo(() => validateButtonsStep(buttons, category), [buttons, category]);
  const draftErrors = React.useMemo(
    () =>
      validateTemplateDraft({
        name,
        category,
        language,
        header: { type: headerType, text: headerText, exampleUrl: headerExampleUrl },
        bodyText,
        bodyExamples,
        footerText,
        buttons,
      }),
    [name, category, language, headerType, headerText, headerExampleUrl, bodyText, bodyExamples, footerText, buttons],
  );

  function addButton(type: TemplateButtonTypeDraft) {
    setButtons((prev) => [...prev, { type, text: '' }]);
  }
  function updateButton(index: number, patch: Partial<TemplateButtonDraft>) {
    setButtons((prev) => prev.map((b, i) => (i === index ? { ...b, ...patch } : b)));
  }
  function removeButton(index: number) {
    setButtons((prev) => prev.filter((_, i) => i !== index));
  }

  function buildPayload() {
    const header =
      headerType === 'TEXT'
        ? { type: 'TEXT' as const, text: headerText.trim() }
        : headerType === 'IMAGE' || headerType === 'VIDEO' || headerType === 'DOCUMENT'
          ? { type: headerType, exampleUrl: headerExampleUrl.trim() }
          : { type: headerType as 'NONE' | 'LOCATION' };

    return {
      connectionId: connection?.id,
      name: name.trim(),
      category,
      language: language.trim(),
      header,
      bodyText,
      bodyExamples,
      footerText: footerText.trim() || undefined,
      buttons: buttons.map((button) => {
        switch (button.type) {
          case 'QUICK_REPLY':
            return { type: 'QUICK_REPLY' as const, text: button.text.trim() };
          case 'URL':
            return { type: 'URL' as const, text: button.text.trim(), url: (button.url ?? '').trim() };
          case 'PHONE_NUMBER':
            return { type: 'PHONE_NUMBER' as const, text: button.text.trim(), phoneNumber: (button.phoneNumber ?? '').trim() };
          case 'COPY_CODE':
            return { type: 'COPY_CODE' as const, exampleCode: (button.exampleCode ?? '').trim() };
        }
      }),
    };
  }

  async function handleSaveDraft() {
    setError(null);
    setBusy(true);
    try {
      const result = await callApi<{ template: TemplateSummary }>('/templates', 'POST', buildPayload());
      router.push(`/templates/${result.template.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save this template.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmit() {
    setError(null);
    setBusy(true);
    try {
      const created = await callApi<{ template: TemplateSummary }>('/templates', 'POST', buildPayload());
      try {
        await callApi(`/templates/${created.template.id}/submit`, 'POST');
      } catch {
        // Submission failed — the row now records ERROR + a safe reason
        // server-side, shown on its own detail page. No second error banner
        // needed here; navigate straight there.
      }
      router.push(`/templates/${created.template.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save this template.');
    } finally {
      setBusy(false);
    }
  }

  const stepIndex = STEP_ORDER.indexOf(step);
  const headerStepError = validateHeaderStep({ type: headerType, text: headerText, exampleUrl: headerExampleUrl });
  const bodyStepError = validateBodyStep(bodyText, bodyExamples);

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <Link href="/templates" className="mb-1 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to templates
        </Link>
        <h2 className="text-xl font-semibold text-foreground">New WhatsApp template</h2>
      </div>

      <ol className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {STEP_ORDER.map((s, i) => (
          <li key={s} className="flex items-center gap-2">
            <span
              className={
                'flex h-6 w-6 items-center justify-center rounded-full border text-[11px] ' +
                (i < stepIndex
                  ? 'border-primary bg-primary text-primary-foreground'
                  : i === stepIndex
                    ? 'border-primary text-primary'
                    : 'border-border text-muted-foreground')
              }
            >
              {i + 1}
            </span>
            <span className={i === stepIndex ? 'font-medium text-foreground' : ''}>{STEP_LABELS[s]}</span>
            {i < STEP_ORDER.length - 1 ? <span className="mx-1 text-border">→</span> : null}
          </li>
        ))}
      </ol>

      {error ? <Alert>{error}</Alert> : null}

      {step === 'connection' ? (
        <Card>
          <CardHeader>
            <CardTitle>Connection</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {!connection ? (
              <Alert>No WhatsApp connection is configured yet. Connect WhatsApp in Settings before creating a template.</Alert>
            ) : (
              <div className="space-y-2 text-sm">
                <p>
                  WhatsApp Business phone number:{' '}
                  <span className="font-medium text-foreground">{connection.displayPhoneNumber ?? 'Not set yet'}</span>
                </p>
                <p className="flex items-center gap-2">
                  Status: <Badge variant={connection.status === 'CONNECTED' ? 'success' : 'warning'}>{connection.status}</Badge>
                </p>
                {connection.status !== 'CONNECTED' ? (
                  <p className="text-xs text-muted-foreground">
                    You can still build this template as a draft, but submitting it to Meta requires an active connection.
                  </p>
                ) : null}
              </div>
            )}
          </CardContent>
          <CardFooter>
            <Button type="button" onClick={() => setStep('type')} disabled={!connection}>
              Next: template type
            </Button>
          </CardFooter>
        </Card>
      ) : null}

      {step === 'type' ? (
        <Card>
          <CardHeader>
            <CardTitle>Template type</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm text-muted-foreground">Choose what kind of header this template has.</p>
            <div className="grid gap-2 sm:grid-cols-2">
              {TEMPLATE_HEADER_TYPES.map((type) => (
                <label
                  key={type}
                  className={
                    'flex cursor-pointer items-start gap-2 rounded-lg border p-3 text-sm ' +
                    (headerType === type ? 'border-primary bg-primary/5' : 'border-border')
                  }
                >
                  <input type="radio" className="mt-1" checked={headerType === type} onChange={() => setHeaderType(type)} />
                  <span>
                    <span className="block font-medium text-foreground">{HEADER_TYPE_LABELS[type]}</span>
                    <span className="block text-xs text-muted-foreground">{HEADER_TYPE_DESCRIPTIONS[type]}</span>
                  </span>
                </label>
              ))}
            </div>
          </CardContent>
          <CardFooter className="flex gap-2">
            <Button type="button" onClick={() => setStep('details')}>
              Next: name, category & language
            </Button>
            <Button type="button" variant="ghost" onClick={() => setStep('connection')}>
              Back
            </Button>
          </CardFooter>
        </Card>
      ) : null}

      {step === 'details' ? (
        <Card>
          <CardHeader>
            <CardTitle>Name, category & language</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="tpl-name">Template name</Label>
              <Input
                id="tpl-name"
                autoComplete="off"
                value={name}
                onChange={(e) => setName(e.target.value.toLowerCase())}
                placeholder="order_confirmation"
              />
              <p className="text-xs text-muted-foreground">Lowercase letters, numbers, and underscores only.</p>
              {name && !isValidTemplateName(name) ? (
                <p className="text-xs text-red-400">Use lowercase letters, numbers, and underscores only.</p>
              ) : null}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="tpl-category">Category</Label>
              <select
                id="tpl-category"
                className="flex h-9 w-full rounded-md border border-border bg-background px-3 text-sm shadow-sm"
                value={category}
                onChange={(e) => setCategory(e.target.value as TemplateCategoryDraft)}
              >
                {TEMPLATE_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="tpl-language">Language code</Label>
              <Input
                id="tpl-language"
                autoComplete="off"
                value={language}
                onChange={(e) => setLanguage(e.target.value)}
                placeholder="en_US"
              />
              <p className="text-xs text-muted-foreground">Meta&apos;s language code, e.g. en_US, es_MX, pt_BR.</p>
            </div>
          </CardContent>
          <CardFooter className="flex gap-2">
            <Button
              type="button"
              onClick={() => setStep('content')}
              disabled={!isValidTemplateName(name) || !language.trim()}
            >
              Next: header, body & footer
            </Button>
            <Button type="button" variant="ghost" onClick={() => setStep('type')}>
              Back
            </Button>
          </CardFooter>
        </Card>
      ) : null}

      {step === 'content' ? (
        <Card>
          <CardHeader>
            <CardTitle>Header, body & footer</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {headerType === 'TEXT' ? (
              <div className="space-y-1.5">
                <Label htmlFor="tpl-header-text">Header text</Label>
                <Input id="tpl-header-text" autoComplete="off" maxLength={60} value={headerText} onChange={(e) => setHeaderText(e.target.value)} />
              </div>
            ) : null}
            {headerType === 'IMAGE' || headerType === 'VIDEO' || headerType === 'DOCUMENT' ? (
              <div className="space-y-1.5">
                <Label htmlFor="tpl-header-example">Example {headerType.toLowerCase()} URL</Label>
                <Input
                  id="tpl-header-example"
                  autoComplete="off"
                  placeholder="https://…"
                  value={headerExampleUrl}
                  onChange={(e) => setHeaderExampleUrl(e.target.value)}
                />
                <p className="text-xs text-muted-foreground">Meta requires a real example file URL to review this header.</p>
              </div>
            ) : null}

            <div className="space-y-1.5">
              <Label htmlFor="tpl-body">Body text</Label>
              <Textarea
                id="tpl-body"
                rows={5}
                maxLength={1024}
                value={bodyText}
                onChange={(e) => setBodyText(e.target.value)}
                placeholder={'Hi {{1}}, your order {{2}} has shipped.'}
              />
              <p className="text-xs text-muted-foreground">
                Use {'{{1}}'}, {'{{2}}'}, … for variables, in sequential order.
              </p>
            </div>
            {bodyVariables.map((variableNumber, index) => (
              <div className="space-y-1.5" key={variableNumber}>
                <Label htmlFor={`tpl-body-example-${index}`}>{`Example value for {{${variableNumber}}}`}</Label>
                <Input
                  id={`tpl-body-example-${index}`}
                  autoComplete="off"
                  value={bodyExamples[index] ?? ''}
                  onChange={(e) => {
                    const next = [...bodyExamples];
                    next[index] = e.target.value;
                    setBodyExamples(next);
                  }}
                />
              </div>
            ))}

            {category !== 'AUTHENTICATION' ? (
              <div className="space-y-1.5">
                <Label htmlFor="tpl-footer">Footer text (optional)</Label>
                <Input id="tpl-footer" autoComplete="off" maxLength={60} value={footerText} onChange={(e) => setFooterText(e.target.value)} />
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                Authentication templates use Meta&apos;s automatic security disclaimer instead of a custom footer.
              </p>
            )}

            <div className="pt-2">
              <p className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Live preview</p>
              <TemplatePreview
                headerType={headerType}
                headerText={headerText}
                bodyText={previewBodyText}
                footerText={footerText || undefined}
                buttons={buttons}
              />
            </div>
          </CardContent>
          <CardFooter className="flex gap-2">
            <Button type="button" onClick={() => setStep('buttons')} disabled={Boolean(headerStepError || bodyStepError)}>
              Next: buttons
            </Button>
            <Button type="button" variant="ghost" onClick={() => setStep('details')}>
              Back
            </Button>
          </CardFooter>
        </Card>
      ) : null}

      {step === 'buttons' ? (
        <Card>
          <CardHeader>
            <CardTitle>Buttons</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {category === 'AUTHENTICATION' ? (
              <p className="text-sm text-muted-foreground">Authentication templates support at most one Copy offer code button.</p>
            ) : null}

            {buttons.map((button, index) => (
              <div key={index} className="space-y-2 rounded-lg border border-border p-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium uppercase text-muted-foreground">{BUTTON_TYPE_LABELS[button.type]}</span>
                  <Button type="button" variant="ghost" size="sm" onClick={() => removeButton(index)}>
                    Remove
                  </Button>
                </div>
                <div className="space-y-1.5">
                  <Label>Button text</Label>
                  <Input autoComplete="off" maxLength={25} value={button.text} onChange={(e) => updateButton(index, { text: e.target.value })} />
                </div>
                {button.type === 'URL' ? (
                  <div className="space-y-1.5">
                    <Label>URL</Label>
                    <Input
                      autoComplete="off"
                      placeholder="https://…"
                      value={button.url ?? ''}
                      onChange={(e) => updateButton(index, { url: e.target.value })}
                    />
                  </div>
                ) : null}
                {button.type === 'PHONE_NUMBER' ? (
                  <div className="space-y-1.5">
                    <Label>Phone number</Label>
                    <Input
                      autoComplete="off"
                      placeholder="+15551234567"
                      value={button.phoneNumber ?? ''}
                      onChange={(e) => updateButton(index, { phoneNumber: e.target.value })}
                    />
                  </div>
                ) : null}
                {button.type === 'COPY_CODE' ? (
                  <div className="space-y-1.5">
                    <Label>Example offer code</Label>
                    <Input
                      autoComplete="off"
                      maxLength={15}
                      value={button.exampleCode ?? ''}
                      onChange={(e) => updateButton(index, { exampleCode: e.target.value })}
                    />
                  </div>
                ) : null}
              </div>
            ))}

            {buttons.length < 10 ? (
              <div className="flex flex-wrap gap-2">
                {TEMPLATE_BUTTON_TYPES.filter((type) => category !== 'AUTHENTICATION' || type === 'COPY_CODE').map((type) => (
                  <Button key={type} type="button" variant="outline" size="sm" onClick={() => addButton(type)}>
                    + {BUTTON_TYPE_LABELS[type]}
                  </Button>
                ))}
              </div>
            ) : null}

            {buttonErrors.length > 0 ? (
              <ul className="space-y-0.5 text-xs text-red-400">
                {buttonErrors.map((message) => (
                  <li key={message}>{message}</li>
                ))}
              </ul>
            ) : null}

            <div className="pt-2">
              <p className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Live preview</p>
              <TemplatePreview
                headerType={headerType}
                headerText={headerText}
                bodyText={previewBodyText}
                footerText={footerText || undefined}
                buttons={buttons}
              />
            </div>
          </CardContent>
          <CardFooter className="flex gap-2">
            <Button type="button" onClick={() => setStep('preview')} disabled={buttonErrors.length > 0}>
              Next: preview
            </Button>
            <Button type="button" variant="ghost" onClick={() => setStep('content')}>
              Back
            </Button>
          </CardFooter>
        </Card>
      ) : null}

      {step === 'preview' ? (
        <Card>
          <CardHeader>
            <CardTitle>Preview & submit</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap gap-2 text-sm">
              <Badge variant="neutral">{name || 'unnamed'}</Badge>
              <Badge variant="primary">{category}</Badge>
              <Badge variant="neutral">{language}</Badge>
            </div>
            <TemplatePreview
              headerType={headerType}
              headerText={headerText}
              bodyText={previewBodyText}
              footerText={footerText || undefined}
              buttons={buttons}
            />

            {draftErrors.length > 0 ? (
              <div className="space-y-1 text-xs text-red-400">
                <p className="font-medium">Fix before submitting:</p>
                <ul className="list-disc space-y-0.5 pl-4">
                  {draftErrors.map((message) => (
                    <li key={message}>{message}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {connection && connection.status !== 'CONNECTED' ? (
              <Alert>
                WhatsApp connection is not active — you can save this as a draft, but submitting to Meta is disabled until
                you connect WhatsApp.
              </Alert>
            ) : null}
          </CardContent>
          <CardFooter className="flex flex-wrap gap-2">
            <Button
              type="button"
              onClick={handleSubmit}
              disabled={busy || draftErrors.length > 0 || !connection || connection.status !== 'CONNECTED'}
            >
              {busy ? 'Submitting…' : 'Submit to Meta'}
            </Button>
            <Button type="button" variant="outline" onClick={handleSaveDraft} disabled={busy || draftErrors.length > 0}>
              {busy ? 'Saving…' : 'Save as draft'}
            </Button>
            <Button type="button" variant="ghost" onClick={() => setStep('buttons')} disabled={busy}>
              Back
            </Button>
          </CardFooter>
        </Card>
      ) : null}
    </div>
  );
}
