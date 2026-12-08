'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { Check, Clock, Copy, Upload, XCircle } from 'lucide-react';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Textarea,
} from '@cloudvision/ui';
import type {
  BillingCycle,
  BillingOverview,
  PaymentMethod,
  PlanSummary,
} from '@cloudvision/shared';

/**
 * Type-only import above: this is a client component, and a *value* import
 * from the @cloudvision/shared barrel drags its Node-only modules
 * (password.ts -> node:crypto) into the browser bundle and fails the build.
 *
 * These three mirror RECEIPT_ALLOWED_MIME_TYPES / RECEIPT_MAX_BYTES /
 * priceForCycle in packages/shared/src/billing-payments.ts. They exist here
 * only to give immediate feedback before upload — the API validates both
 * the file and the amount again, and its answer is the authoritative one.
 */
const RECEIPT_ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const RECEIPT_MAX_BYTES = 5 * 1024 * 1024;

function priceForCycle(
  plan: { monthlyPrice: string; yearlyPrice: string },
  cycle: BillingCycle,
): string {
  return cycle === 'YEARLY' ? plan.yearlyPrice : plan.monthlyPrice;
}

/**
 * The customer's whole manual-payment journey on one page:
 *
 *   Choose plan → Payment instructions → Submit proof → Pending → Active
 *
 * Every figure shown comes from the `plans` prop (the API's Plan rows) and
 * the payee number from `overview.instructions` (API configuration) — there
 * is no price, limit or account number hardcoded in this file.
 */
export function SubscriptionClient({
  plans,
  overview,
  canManage,
}: {
  plans: PlanSummary[];
  overview: BillingOverview;
  /** BILLING_MANAGE — without it the page is read-only. */
  canManage: boolean;
}) {
  const router = useRouter();
  const [selectedCode, setSelectedCode] = React.useState<string | null>(overview.planCode);
  const [cycle, setCycle] = React.useState<BillingCycle>('MONTHLY');

  const selectedPlan = plans.find((plan) => plan.code === selectedCode) ?? null;
  const latest = overview.latestSubmission;

  if (overview.state === 'PENDING_VERIFICATION' && latest) {
    return <PendingVerification overview={overview} onRefresh={() => router.refresh()} />;
  }

  return (
    <div className="space-y-8">
      {overview.state === 'ACTIVE' ? <ActiveBanner overview={overview} /> : null}

      {overview.state === 'REJECTED' && latest?.rejectionReason ? (
        <Card className="border-destructive/50 bg-destructive/5">
          <CardHeader className="gap-1">
            <div className="flex items-center gap-2">
              <XCircle className="size-5 text-destructive" />
              <CardTitle className="text-base">Your last payment was not verified</CardTitle>
            </div>
            <CardDescription>
              Reason: {latest.rejectionReason}. Please check the details and submit a new payment
              proof below.
            </CardDescription>
          </CardHeader>
        </Card>
      ) : null}

      <section className="space-y-4">
        <div>
          <h3 className="text-lg font-semibold tracking-tight">1. Choose your plan</h3>
          <p className="text-sm text-muted-foreground">
            Pick the plan you want, then send the payment and upload your receipt.
          </p>
        </div>

        <BillingCycleToggle cycle={cycle} onChange={setCycle} />

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {plans.map((plan) => (
            <SelectablePlanCard
              key={plan.id}
              plan={plan}
              cycle={cycle}
              selected={plan.code === selectedCode}
              disabled={!overview.canSubmitProof || !canManage}
              onSelect={() => setSelectedCode(plan.code)}
            />
          ))}
        </div>
      </section>

      {selectedPlan && overview.canSubmitProof && canManage ? (
        <>
          <PaymentInstructions
            instructions={overview.instructions}
            amountLabel={formatAmount(selectedPlan, cycle)}
          />
          <PaymentProofForm
            plan={selectedPlan}
            cycle={cycle}
            amountLabel={formatAmount(selectedPlan, cycle)}
            onSubmitted={() => router.refresh()}
          />
        </>
      ) : null}

      {!canManage ? (
        <Alert>
          Only a workspace admin can choose a plan or submit payment. Ask an admin on your team to
          complete this step.
        </Alert>
      ) : null}
    </div>
  );
}

// --- step 1: plan selection --------------------------------------------------

function BillingCycleToggle({
  cycle,
  onChange,
}: {
  cycle: BillingCycle;
  onChange: (next: BillingCycle) => void;
}) {
  return (
    <div className="inline-flex rounded-lg border border-border bg-muted/40 p-1">
      {(['MONTHLY', 'YEARLY'] as const).map((value) => (
        <button
          key={value}
          type="button"
          onClick={() => onChange(value)}
          className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
            cycle === value
              ? 'bg-background text-foreground shadow-sm'
              : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          {value === 'MONTHLY' ? 'Monthly' : 'Yearly'}
        </button>
      ))}
    </div>
  );
}

function SelectablePlanCard({
  plan,
  cycle,
  selected,
  disabled,
  onSelect,
}: {
  plan: PlanSummary;
  cycle: BillingCycle;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  return (
    <Card
      className={`flex h-full flex-col ${selected ? 'border-primary/60 bg-primary/5 shadow-md' : ''}`}
    >
      <CardHeader className="gap-0 pb-0">
        <div className="flex min-h-6 items-center justify-between gap-3">
          <CardTitle className="text-lg tracking-tight">{plan.name}</CardTitle>
          {selected ? (
            <Badge variant="primary" className="shrink-0">
              Selected
            </Badge>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col pt-3">
        <CardDescription className="flex-1 leading-relaxed">{plan.description}</CardDescription>
        <div className="mt-5 border-t border-border/70 pt-5">
          <p className="text-2xl font-semibold tracking-tight text-foreground">
            {formatAmount(plan, cycle)}
          </p>
          <p className="mt-1 text-sm text-muted-foreground">
            per {cycle === 'YEARLY' ? 'year' : 'month'}
          </p>
        </div>
        <ul className="mt-5 space-y-2 text-sm text-muted-foreground">
          <li>{plan.teamMemberLimit.toLocaleString('en-US')} team members</li>
          <li>{plan.contactLimit.toLocaleString('en-US')} contacts</li>
          <li>{plan.monthlyOutboundMessageLimit.toLocaleString('en-US')} outbound messages/mo</li>
        </ul>
        <div className="mt-6">
          <Button
            type="button"
            variant={selected ? 'default' : 'outline'}
            className="w-full"
            disabled={disabled}
            onClick={onSelect}
          >
            {selected ? 'Selected' : 'Select this plan'}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

// --- step 2: where to pay ----------------------------------------------------

function PaymentInstructions({
  instructions,
  amountLabel,
}: {
  instructions: BillingOverview['instructions'];
  amountLabel: string;
}) {
  return (
    <section className="space-y-4">
      <div>
        <h3 className="text-lg font-semibold tracking-tight">2. Send the payment</h3>
        <p className="text-sm text-muted-foreground">
          All payments are verified manually by our team — there is no automatic card payment.
        </p>
      </div>

      <Card>
        <CardContent className="space-y-4 p-6">
          <p className="text-sm text-muted-foreground">
            Transfer <span className="font-medium text-foreground">{amountLabel}</span> to this
            bank account:
          </p>
          <div className="rounded-lg border border-border p-4">
            <p className="font-semibold text-foreground">{instructions.bankName}</p>
            <p className="mt-1 text-sm text-muted-foreground">
              Account title: {instructions.payeeName ?? 'Payment account'}
            </p>
          </div>
          <CopyableNumber value={instructions.accountNumber} label="Account number" />
          {instructions.iban ? <CopyableNumber value={instructions.iban} label="IBAN" /> : null}

          <p className="text-sm text-muted-foreground">Then upload your payment receipt below.</p>
        </CardContent>
      </Card>
    </section>
  );
}

function CopyableNumber({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = React.useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard can be blocked (insecure context, denied permission) —
      // the number is on screen either way, so this is never fatal.
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-primary/30 bg-primary/5 p-4">
      <div className="min-w-0">
        <p className="text-xs text-muted-foreground">{label}</p>
        <p className="font-mono text-xl font-semibold tracking-wide text-foreground">{value}</p>
      </div>
      <Button type="button" variant="outline" size="sm" onClick={copy} className="ml-auto">
        {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
}

// --- step 3: submit proof ----------------------------------------------------

function PaymentProofForm({
  plan,
  cycle,
  amountLabel,
  onSubmitted,
}: {
  plan: PlanSummary;
  cycle: BillingCycle;
  amountLabel: string;
  onSubmitted: () => void;
}) {
  const method: PaymentMethod = 'BANK_TRANSFER';
  const [referenceId, setReferenceId] = React.useState('');
  const [note, setNote] = React.useState('');
  const [file, setFile] = React.useState<File | null>(null);
  const [fileError, setFileError] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  function pickFile(next: File | null) {
    setFileError(null);
    if (!next) {
      setFile(null);
      return;
    }
    if (!RECEIPT_ALLOWED_MIME_TYPES.includes(next.type)) {
      setFileError('Upload a JPG, PNG, WEBP image or a PDF.');
      setFile(null);
      return;
    }
    if (next.size > RECEIPT_MAX_BYTES) {
      setFileError('The receipt must be 5 MB or smaller.');
      setFile(null);
      return;
    }
    setFile(next);
  }

  const canSubmit = referenceId.trim().length >= 4 && file !== null && !busy;

  async function submit() {
    if (!file) {
      setFileError('Attach your payment receipt before submitting.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.append('planCode', plan.code);
      form.append('billingCycle', cycle);
      form.append('method', method);
      form.append('referenceId', referenceId.trim());
      if (note.trim()) form.append('note', note.trim());
      form.append('receipt', file);

      const res = await fetch('/api/backend/billing/payment-proof', {
        method: 'POST',
        body: form,
      });
      const json = (await res.json().catch(() => null)) as { message?: string } | null;
      if (!res.ok) {
        throw new Error(json?.message ?? 'Could not submit your payment proof.');
      }
      onSubmitted();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not submit your payment proof.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-4">
      <div>
        <h3 className="text-lg font-semibold tracking-tight">3. Submit your payment proof</h3>
        <p className="text-sm text-muted-foreground">
          Our team verifies every payment by hand, usually within one business day.
        </p>
      </div>

      <Card>
        <CardContent className="space-y-4 p-6">
          {error ? <Alert>{error}</Alert> : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>Plan</Label>
              <Input
                value={`${plan.name} · ${cycle === 'YEARLY' ? 'Yearly' : 'Monthly'}`}
                readOnly
              />
            </div>
            <div className="space-y-1.5">
              <Label>Amount</Label>
              {/* Display only — the API recomputes this from the Plan row. */}
              <Input value={amountLabel} readOnly />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="payment-method">Payment method</Label>
              <Input id="payment-method" value="Bank Transfer" readOnly />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="reference-id">Transaction / Reference ID</Label>
              <Input
                id="reference-id"
                autoComplete="off"
                placeholder="e.g. TXN123456789"
                value={referenceId}
                onChange={(event) => setReferenceId(event.target.value)}
              />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="receipt">Payment screenshot / receipt</Label>
              <input
                id="receipt"
                type="file"
                accept={RECEIPT_ALLOWED_MIME_TYPES.join(',')}
                onChange={(event) => pickFile(event.target.files?.[0] ?? null)}
                className="block w-full text-sm text-muted-foreground file:mr-3 file:rounded-md file:border-0 file:bg-primary file:px-3 file:py-2 file:text-sm file:font-medium file:text-primary-foreground hover:file:bg-primary/90"
              />
              {file ? (
                <p className="text-xs text-muted-foreground">
                  Selected: <span className="font-medium text-foreground">{file.name}</span> (
                  {Math.ceil(file.size / 1024).toLocaleString('en-US')} KB)
                </p>
              ) : null}
              {fileError ? (
                <p className="text-xs font-medium text-destructive">{fileError}</p>
              ) : null}
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="note">Note (optional)</Label>
              <Textarea
                id="note"
                rows={2}
                placeholder="Anything our team should know about this payment."
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
            </div>
          </div>

          <Button type="button" onClick={submit} disabled={!canSubmit}>
            <Upload className="size-4" />
            {busy ? 'Submitting…' : 'Submit Payment Proof'}
          </Button>
        </CardContent>
      </Card>
    </section>
  );
}

// --- terminal states ---------------------------------------------------------

function PendingVerification({
  overview,
  onRefresh,
}: {
  overview: BillingOverview;
  onRefresh: () => void;
}) {
  const submission = overview.latestSubmission!;
  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <Card className="border-amber-500/50 bg-amber-500/5">
        <CardHeader className="gap-2">
          <div className="flex items-center gap-2">
            <Clock className="size-5 text-amber-600" />
            <CardTitle>Payment proof submitted</CardTitle>
            <Badge variant="warning">Pending verification</Badge>
          </div>
          <CardDescription>
            Your payment is being reviewed. You will receive access after approval.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <dl className="grid gap-3 sm:grid-cols-2">
            <Detail label="Plan" value={submission.planName} />
            <Detail
              label="Amount"
              value={`${submission.currency === 'PKR' ? 'Rs. ' : '$'}${Number(
                submission.amount,
              ).toLocaleString('en-US')}`}
            />
            <Detail
              label="Method"
              value={
                submission.method === 'MOBILE_WALLET' ? 'Mobile Wallet' : 'Bank / Raast Transfer'
              }
            />
            <Detail label="Reference" value={submission.referenceId} />
            <Detail label="Submitted" value={new Date(submission.submittedAt).toLocaleString()} />
            <Detail label="Receipt" value={submission.receiptFilename} />
          </dl>
          <div className="flex flex-wrap gap-2 pt-1">
            <a
              href={`/api/backend/billing/payments/${submission.id}/receipt`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-9 items-center justify-center rounded-md border border-border px-4 text-sm font-medium transition-colors hover:bg-muted"
            >
              View my receipt
            </a>
            <Button type="button" variant="outline" onClick={onRefresh}>
              Check status
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function ActiveBanner({ overview }: { overview: BillingOverview }) {
  return (
    <Card className="border-emerald-500/50 bg-emerald-500/5">
      <CardHeader className="gap-1">
        <div className="flex items-center gap-2">
          <Check className="size-5 text-emerald-600" />
          <CardTitle className="text-base">Subscription active</CardTitle>
          <Badge variant="success">Active</Badge>
        </div>
        <CardDescription>
          Plan: {overview.planName ?? '—'}
          {overview.whatsappConnected ? '' : ' · Next step: Connect WhatsApp'}
        </CardDescription>
      </CardHeader>
    </Card>
  );
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 break-words text-sm font-medium text-foreground">{value}</dd>
    </div>
  );
}

function formatAmount(plan: PlanSummary, cycle: BillingCycle): string {
  const raw = priceForCycle(plan, cycle);
  const value = Number(raw);
  if (!Number.isFinite(value)) return raw;
  return plan.currency === 'PKR'
    ? `Rs. ${value.toLocaleString('en-US')}`
    : `$${value.toLocaleString('en-US')}`;
}
