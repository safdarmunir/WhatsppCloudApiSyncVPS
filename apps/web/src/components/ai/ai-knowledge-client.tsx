'use client';

import * as React from 'react';
import Link from 'next/link';
import { ArrowLeft, BookOpen, FileText, Plus, Trash2, Upload } from 'lucide-react';
import { Alert, Badge, Button, Card, CardContent, CardHeader, CardTitle, EmptyState, Input, Label, Spinner, Textarea } from '@cloudvision/ui';
import {
  KNOWLEDGE_PDF_MAX_BYTES,
  type KnowledgeSourceStatus,
  type KnowledgeSourceView,
} from '@cloudvision/shared/ai-agent';

const STATUS_VARIANT: Record<KnowledgeSourceStatus, 'neutral' | 'success' | 'danger'> = {
  PROCESSING: 'neutral',
  READY: 'success',
  FAILED: 'danger',
};

type Tab = 'text' | 'faq' | 'pdf';

export interface AiKnowledgeClientProps {
  initial: KnowledgeSourceView[];
  canManage: boolean;
}

/**
 * The knowledge base: what the agent is allowed to answer from.
 *
 * Nothing here is crawled or fetched — a workspace adds its own text, its own
 * Q&A pairs, or its own PDF, and can see and delete every piece of it.
 */
export function AiKnowledgeClient({ initial, canManage }: AiKnowledgeClientProps) {
  const [sources, setSources] = React.useState(initial);
  const [tab, setTab] = React.useState<Tab>('text');
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [deleting, setDeleting] = React.useState<string | null>(null);

  const [text, setText] = React.useState({ title: '', content: '' });
  const [faq, setFaq] = React.useState({ title: '', items: [{ question: '', answer: '' }] });
  const [pdfTitle, setPdfTitle] = React.useState('');
  const fileRef = React.useRef<HTMLInputElement>(null);

  const reload = React.useCallback(async () => {
    const res = await fetch('/api/backend/ai-agent/knowledge');
    if (res.ok) setSources(((await res.json()) as { sources: KnowledgeSourceView[] }).sources);
  }, []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      if (tab === 'pdf') {
        const file = fileRef.current?.files?.[0];
        if (!file) throw new Error('Choose a PDF first.');
        if (file.size > KNOWLEDGE_PDF_MAX_BYTES) throw new Error('That PDF is larger than 10 MB.');
        const form = new FormData();
        form.append('file', file);
        if (pdfTitle.trim()) form.append('title', pdfTitle.trim());
        const res = await fetch('/api/backend/ai-agent/knowledge/pdf', { method: 'POST', body: form });
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { message?: string } | null;
          throw new Error(body?.message ?? 'That PDF could not be added.');
        }
        setPdfTitle('');
        if (fileRef.current) fileRef.current.value = '';
      } else {
        const path = tab === 'text' ? '/ai-agent/knowledge/text' : '/ai-agent/knowledge/faq';
        const payload =
          tab === 'text'
            ? { title: text.title, content: text.content }
            : { title: faq.title, items: faq.items.filter((item) => item.question.trim() && item.answer.trim()) };
        const res = await fetch(`/api/backend${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { message?: string } | null;
          throw new Error(body?.message ?? 'That could not be added.');
        }
        if (tab === 'text') setText({ title: '', content: '' });
        else setFaq({ title: '', items: [{ question: '', answer: '' }] });
      }
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'That could not be added.');
    } finally {
      setBusy(false);
    }
  }

  async function remove(source: KnowledgeSourceView) {
    setError(null);
    setDeleting(source.id);
    try {
      const res = await fetch(`/api/backend/ai-agent/knowledge/${source.id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error('That source could not be deleted.');
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'That source could not be deleted.');
    } finally {
      setDeleting(null);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <Link href="/ai-agent" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-4 w-4" aria-hidden />
          Back to AI Agent
        </Link>
        <h2 className="mt-2 flex items-center gap-2 text-xl font-semibold text-foreground">
          <BookOpen className="h-5 w-5" aria-hidden />
          Knowledge base
        </h2>
        <p className="text-sm text-muted-foreground">
          The agent answers from this and nothing else. If an answer is not here, it hands over instead of guessing.
        </p>
      </div>

      {error ? <Alert>{error}</Alert> : null}

      {canManage ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Add knowledge</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap gap-2">
              {(['text', 'faq', 'pdf'] as Tab[]).map((option) => (
                <Button
                  key={option}
                  type="button"
                  size="sm"
                  variant={tab === option ? 'default' : 'outline'}
                  onClick={() => setTab(option)}
                >
                  {option === 'text' ? 'Text' : option === 'faq' ? 'Q&A' : 'PDF'}
                </Button>
              ))}
            </div>

            <form className="space-y-3" onSubmit={submit}>
              {tab === 'text' ? (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="k-title">Title</Label>
                    <Input
                      id="k-title"
                      value={text.title}
                      onChange={(event) => setText({ ...text, title: event.target.value })}
                      placeholder="Delivery policy"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="k-content">Content</Label>
                    <Textarea
                      id="k-content"
                      rows={6}
                      value={text.content}
                      onChange={(event) => setText({ ...text, content: event.target.value })}
                      placeholder="Orders placed before 4 PM are dispatched the same day…"
                    />
                  </div>
                </>
              ) : null}

              {tab === 'faq' ? (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="f-title">Title</Label>
                    <Input
                      id="f-title"
                      value={faq.title}
                      onChange={(event) => setFaq({ ...faq, title: event.target.value })}
                      placeholder="General FAQ"
                    />
                  </div>
                  {faq.items.map((item, index) => (
                    <div key={index} className="grid gap-2 rounded-lg border border-border p-3 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label htmlFor={`q-${index}`}>Question</Label>
                        <Input
                          id={`q-${index}`}
                          value={item.question}
                          onChange={(event) => {
                            const items = [...faq.items];
                            items[index] = { ...items[index]!, question: event.target.value };
                            setFaq({ ...faq, items });
                          }}
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor={`a-${index}`}>Answer</Label>
                        <Input
                          id={`a-${index}`}
                          value={item.answer}
                          onChange={(event) => {
                            const items = [...faq.items];
                            items[index] = { ...items[index]!, answer: event.target.value };
                            setFaq({ ...faq, items });
                          }}
                        />
                      </div>
                    </div>
                  ))}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setFaq({ ...faq, items: [...faq.items, { question: '', answer: '' }] })}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Add another question
                  </Button>
                </>
              ) : null}

              {tab === 'pdf' ? (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="p-title">Title (optional)</Label>
                    <Input
                      id="p-title"
                      value={pdfTitle}
                      onChange={(event) => setPdfTitle(event.target.value)}
                      placeholder="Product catalogue"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="p-file">PDF file</Label>
                    <Input id="p-file" ref={fileRef} type="file" accept="application/pdf" />
                    <p className="text-xs text-muted-foreground">
                      Up to 10 MB. Text is extracted once, on upload — the file itself is not kept.
                    </p>
                  </div>
                </>
              ) : null}

              <Button type="submit" disabled={busy}>
                {busy ? <Spinner className="h-4 w-4" /> : tab === 'pdf' ? <Upload className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
                Add to knowledge base
              </Button>
            </form>
          </CardContent>
        </Card>
      ) : null}

      {sources.length === 0 ? (
        <EmptyState
          icon={<FileText className="h-8 w-8" />}
          title="Nothing in the knowledge base yet"
          description="Add your policies, prices or a Q&A list so the agent has something to answer from."
        />
      ) : (
        <div className="space-y-2">
          {sources.map((source) => (
            <div
              key={source.id}
              data-testid="knowledge-source"
              className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border p-4"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-foreground">{source.title}</span>
                  <Badge variant="neutral">{source.type}</Badge>
                  <Badge variant={STATUS_VARIANT[source.status]}>{source.status}</Badge>
                  <span className="text-xs text-muted-foreground">{source.chunkCount} pieces</span>
                </div>
                {source.preview ? (
                  <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">{source.preview}</p>
                ) : null}
                {source.errorMessage ? <p className="mt-1 text-sm text-red-400">{source.errorMessage}</p> : null}
              </div>
              {canManage ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => remove(source)}
                  disabled={deleting === source.id}
                  aria-label={`Delete ${source.title}`}
                >
                  {deleting === source.id ? <Spinner className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
                  Delete
                </Button>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
