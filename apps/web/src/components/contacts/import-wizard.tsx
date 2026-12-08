'use client';

import * as React from 'react';
import Link from 'next/link';
import Papa from 'papaparse';
import { Workbook } from 'exceljs';
import { ArrowLeft, CheckCircle2, Download, FileSpreadsheet, Upload } from 'lucide-react';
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
} from '@cloudvision/ui';
import type { GroupSummary, ImportResult, ImportRowError } from '@cloudvision/shared';

export interface ImportWizardProps {
  initialGroups: GroupSummary[];
}

/** The six columns the import pipeline understands — everything else in the uploaded file is ignored. */
export type ImportTargetField = 'name' | 'phone' | 'email' | 'picture' | 'company' | 'city';

export const IMPORT_TARGET_FIELDS: readonly ImportTargetField[] = [
  'phone',
  'name',
  'email',
  'picture',
  'company',
  'city',
];

export const IMPORT_TARGET_LABELS: Record<ImportTargetField, string> = {
  phone: 'Phone (required)',
  name: 'Name',
  email: 'Email',
  picture: 'Picture URL',
  company: 'Company',
  city: 'City',
};

const FIELD_ALIASES: Record<ImportTargetField, string[]> = {
  phone: [
    'phone',
    'phone number',
    'phonenumber',
    'mobile',
    'mobile number',
    'whatsapp',
    'whatsapp number',
    'number',
    'wa id',
    'waid',
    'contact number',
    'cell',
    'telephone',
    'tel',
  ],
  name: ['name', 'full name', 'fullname', 'contact name', 'customer name', 'contact'],
  email: ['email', 'email address', 'e-mail', 'e mail'],
  picture: ['picture', 'photo', 'avatar', 'image', 'picture url', 'photo url', 'profile picture'],
  company: ['company', 'company name', 'organization', 'organisation', 'business', 'business name'],
  city: ['city', 'town', 'location'],
};

function normalizeHeader(header: string): string {
  return header
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ');
}

export type ColumnMapping = Partial<Record<ImportTargetField, string>>;

/**
 * Pure, unit-tested (see import-wizard.test.ts): given the raw header row
 * from an uploaded file, guesses which header maps to which target field by
 * common alias, in priority order so `phone` always wins first pick. A
 * header can only be claimed by one field; unmatched fields are simply left
 * unmapped for the user to fill in manually on the Map step.
 */
export function detectColumnMapping(headers: string[]): ColumnMapping {
  const mapping: ColumnMapping = {};
  const used = new Set<string>();
  for (const field of IMPORT_TARGET_FIELDS) {
    const aliases = FIELD_ALIASES[field];
    const match = headers.find((header) => !used.has(header) && aliases.includes(normalizeHeader(header)));
    if (match) {
      mapping[field] = match;
      used.add(match);
    }
  }
  return mapping;
}

const MAX_ROWS = 5000;

interface ParsedFile {
  fileName: string;
  headers: string[];
  rows: Record<string, string>[];
}

async function parseCsvFile(file: File): Promise<ParsedFile> {
  return new Promise((resolve, reject) => {
    Papa.parse<Record<string, string>>(file, {
      header: true,
      skipEmptyLines: true,
      complete: (results) => {
        const headers = (results.meta.fields ?? []).map((header) => header.trim()).filter(Boolean);
        resolve({ fileName: file.name, headers, rows: results.data });
      },
      error: (error: Error) => reject(error),
    });
  });
}

async function parseXlsxFile(file: File): Promise<ParsedFile> {
  const buffer = await file.arrayBuffer();
  const workbook = new Workbook();
  await workbook.xlsx.load(buffer);
  const worksheet = workbook.worksheets[0];
  if (!worksheet) {
    throw new Error('The workbook has no sheets.');
  }

  const headers: string[] = [];
  const rows: Record<string, string>[] = [];

  worksheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) {
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        headers[colNumber - 1] = String(cell.value ?? '').trim();
      });
      return;
    }
    const record: Record<string, string> = {};
    row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      const header = headers[colNumber - 1];
      if (!header) return;
      const text = cell.text ?? (cell.value == null ? '' : String(cell.value));
      record[header] = text.trim();
    });
    rows.push(record);
  });

  return { fileName: file.name, headers: headers.filter(Boolean), rows };
}

function isRowBlank(row: Record<string, string>): boolean {
  return Object.values(row).every((value) => !value || !value.trim());
}

function buildImportRows(parsedRows: Record<string, string>[], mapping: ColumnMapping) {
  const get = (row: Record<string, string>, field: ImportTargetField): string | undefined => {
    const header = mapping[field];
    if (!header) return undefined;
    const value = row[header];
    return value && value.trim() ? value.trim() : undefined;
  };

  return parsedRows
    .filter((row) => !isRowBlank(row))
    .map((row) => ({
      name: get(row, 'name'),
      phone: get(row, 'phone') ?? '',
      email: get(row, 'email'),
      picture: get(row, 'picture'),
      company: get(row, 'company'),
      city: get(row, 'city'),
    }));
}

function buildInvalidRowsCsv(rows: ImportRowError[]): string {
  const escape = (value: string) => `"${value.replace(/"/g, '""')}"`;
  const header = ['Row', 'Name', 'Phone', 'Reason'].join(',');
  const lines = rows.map((row) =>
    [String(row.rowIndex + 1), escape(row.name ?? ''), escape(row.phone ?? ''), escape(row.reason)].join(','),
  );
  return [header, ...lines].join('\n');
}

function downloadCsv(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

type WizardStep = 'upload' | 'map' | 'group' | 'preview' | 'result';
type GroupMode = 'existing' | 'new';

const STEP_LABELS: Record<WizardStep, string> = {
  upload: 'Upload file',
  map: 'Map columns',
  group: 'Choose group',
  preview: 'Preview',
  result: 'Import',
};
const STEP_ORDER: WizardStep[] = ['upload', 'map', 'group', 'preview', 'result'];

async function postImport(body: unknown): Promise<ImportResult> {
  const res = await fetch('/api/backend/contacts/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => null)) as { result?: ImportResult; message?: string } | null;
  if (!res.ok || !json?.result) {
    throw new Error(json?.message ?? 'Import failed.');
  }
  return json.result;
}

export function ImportWizard({ initialGroups }: ImportWizardProps) {
  const [step, setStep] = React.useState<WizardStep>('upload');
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const [parsed, setParsed] = React.useState<ParsedFile | null>(null);
  const [mapping, setMapping] = React.useState<ColumnMapping>({});

  const [groups, setGroups] = React.useState(initialGroups);
  const [groupMode, setGroupMode] = React.useState<GroupMode>(groups.length > 0 ? 'existing' : 'new');
  const [selectedGroupId, setSelectedGroupId] = React.useState(groups[0]?.id ?? '');
  const [newGroupName, setNewGroupName] = React.useState('');

  const [previewResult, setPreviewResult] = React.useState<ImportResult | null>(null);
  const [finalResult, setFinalResult] = React.useState<ImportResult | null>(null);

  async function handleFileSelected(file: File) {
    setError(null);
    setBusy(true);
    try {
      const isXlsx = /\.xlsx?$/i.test(file.name);
      const result = isXlsx ? await parseXlsxFile(file) : await parseCsvFile(file);
      const usableRows = result.rows.filter((row) => !isRowBlank(row));
      if (usableRows.length === 0) {
        throw new Error('No data rows found in this file.');
      }
      if (usableRows.length > MAX_ROWS) {
        throw new Error(
          `This file has ${usableRows.length} rows — a single import is limited to ${MAX_ROWS}. Split it into smaller files.`,
        );
      }
      if (result.headers.length === 0) {
        throw new Error('Could not detect a header row in this file.');
      }
      setParsed(result);
      setMapping(detectColumnMapping(result.headers));
      setStep('map');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to read this file.');
    } finally {
      setBusy(false);
    }
  }

  const importRows = React.useMemo(() => {
    if (!parsed) return [];
    return buildImportRows(parsed.rows, mapping);
  }, [parsed, mapping]);

  const canMapNext = Boolean(mapping.phone);
  const canGroupNext =
    groupMode === 'existing' ? Boolean(selectedGroupId) : newGroupName.trim().length > 0;

  function groupSelection() {
    return groupMode === 'existing'
      ? ({ mode: 'existing' as const, groupId: selectedGroupId })
      : ({ mode: 'new' as const, name: newGroupName.trim() });
  }

  async function handlePreview() {
    setError(null);
    setBusy(true);
    try {
      const result = await postImport({ rows: importRows, group: groupSelection(), dryRun: true });
      setPreviewResult(result);
      setStep('preview');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to preview this import.');
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmImport() {
    setError(null);
    setBusy(true);
    try {
      const result = await postImport({ rows: importRows, group: groupSelection(), dryRun: false });
      setFinalResult(result);
      setStep('result');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import contacts.');
    } finally {
      setBusy(false);
    }
  }

  const stepIndex = STEP_ORDER.indexOf(step);

  return (
    <div className="max-w-4xl space-y-6">
      <div className="flex items-center justify-between gap-3">
        <div>
          <Link
            href="/contacts"
            className="mb-1 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to contacts
          </Link>
          <h2 className="text-xl font-semibold text-foreground">Import contacts</h2>
        </div>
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

      {step === 'upload' ? <UploadStep busy={busy} onFile={handleFileSelected} /> : null}

      {step === 'map' && parsed ? (
        <MapStep
          headers={parsed.headers}
          sampleRows={parsed.rows.slice(0, 5)}
          mapping={mapping}
          onChange={setMapping}
          onBack={() => setStep('upload')}
          onNext={() => setStep('group')}
          canNext={canMapNext}
        />
      ) : null}

      {step === 'group' ? (
        <GroupStep
          groups={groups}
          groupMode={groupMode}
          setGroupMode={setGroupMode}
          selectedGroupId={selectedGroupId}
          setSelectedGroupId={setSelectedGroupId}
          newGroupName={newGroupName}
          setNewGroupName={setNewGroupName}
          onGroupsRefetched={setGroups}
          onBack={() => setStep('map')}
          onNext={handlePreview}
          canNext={canGroupNext}
          busy={busy}
        />
      ) : null}

      {step === 'preview' && previewResult ? (
        <PreviewStep
          result={previewResult}
          onBack={() => setStep('group')}
          onConfirm={handleConfirmImport}
          busy={busy}
        />
      ) : null}

      {step === 'result' && finalResult ? <ResultStep result={finalResult} /> : null}
    </div>
  );
}

function UploadStep({ busy, onFile }: { busy: boolean; onFile: (file: File) => void }) {
  const inputRef = React.useRef<HTMLInputElement>(null);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Upload a CSV or XLSX file</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          Supported columns: name, phone, email, picture, company, city. Phone is the only required column — up to{' '}
          {MAX_ROWS.toLocaleString()} rows per file.
        </p>
        <div
          className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border p-10 text-center"
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            event.preventDefault();
            const file = event.dataTransfer.files[0];
            if (file) onFile(file);
          }}
        >
          <FileSpreadsheet className="h-8 w-8 text-muted-foreground" />
          <p className="text-sm text-muted-foreground">Drag a .csv or .xlsx file here, or</p>
          <Button type="button" variant="outline" disabled={busy} onClick={() => inputRef.current?.click()}>
            <Upload className="h-4 w-4" />
            {busy ? 'Reading file…' : 'Choose file'}
          </Button>
          <input
            ref={inputRef}
            type="file"
            accept=".csv,.xlsx,.xls"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) onFile(file);
              event.target.value = '';
            }}
          />
        </div>
      </CardContent>
    </Card>
  );
}

interface MapStepProps {
  headers: string[];
  sampleRows: Record<string, string>[];
  mapping: ColumnMapping;
  onChange: (mapping: ColumnMapping) => void;
  onBack: () => void;
  onNext: () => void;
  canNext: boolean;
}

function MapStep({ headers, sampleRows, mapping, onChange, onBack, onNext, canNext }: MapStepProps) {
  function setField(field: ImportTargetField, header: string) {
    onChange({ ...mapping, [field]: header || undefined });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Map columns</CardTitle>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="grid gap-4 sm:grid-cols-2">
          {IMPORT_TARGET_FIELDS.map((field) => (
            <div key={field} className="space-y-1.5">
              <Label htmlFor={`map-${field}`}>{IMPORT_TARGET_LABELS[field]}</Label>
              <select
                id={`map-${field}`}
                className="flex h-9 w-full rounded-md border border-border bg-background px-3 text-sm shadow-sm"
                value={mapping[field] ?? ''}
                onChange={(event) => setField(field, event.target.value)}
              >
                <option value="">— Don&apos;t import —</option>
                {headers.map((header) => (
                  <option key={header} value={header}>
                    {header}
                  </option>
                ))}
              </select>
            </div>
          ))}
        </div>

        <div>
          <p className="mb-2 text-xs font-medium uppercase text-muted-foreground">Preview (first {sampleRows.length} rows)</p>
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground">
                <tr>
                  {IMPORT_TARGET_FIELDS.map((field) => (
                    <th key={field} className="px-3 py-2 font-medium">
                      {IMPORT_TARGET_LABELS[field]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sampleRows.map((row, i) => (
                  <tr key={i} className="border-t border-border">
                    {IMPORT_TARGET_FIELDS.map((field) => {
                      const header = mapping[field];
                      const value = header ? row[header] : '';
                      return (
                        <td key={field} className="px-3 py-2 text-muted-foreground">
                          {value || '—'}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </CardContent>
      <CardFooter className="flex gap-2">
        <Button type="button" onClick={onNext} disabled={!canNext}>
          Next: choose group
        </Button>
        <Button type="button" variant="ghost" onClick={onBack}>
          Back
        </Button>
      </CardFooter>
    </Card>
  );
}

interface GroupStepProps {
  groups: GroupSummary[];
  groupMode: GroupMode;
  setGroupMode: (mode: GroupMode) => void;
  selectedGroupId: string;
  setSelectedGroupId: (id: string) => void;
  newGroupName: string;
  setNewGroupName: (name: string) => void;
  onGroupsRefetched: (groups: GroupSummary[]) => void;
  onBack: () => void;
  onNext: () => void;
  canNext: boolean;
  busy: boolean;
}

function GroupStep({
  groups,
  groupMode,
  setGroupMode,
  selectedGroupId,
  setSelectedGroupId,
  newGroupName,
  setNewGroupName,
  onGroupsRefetched,
  onBack,
  onNext,
  canNext,
  busy,
}: GroupStepProps) {
  React.useEffect(() => {
    let cancelled = false;
    fetch('/api/backend/groups')
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { groups?: GroupSummary[] } | null) => {
        if (!cancelled && json?.groups) onGroupsRefetched(json.groups);
      })
      .catch(() => {
        // Keep showing whatever groups were loaded server-side.
      });
    return () => {
      cancelled = true;
    };
  }, [onGroupsRefetched]);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Assign contacts to a group</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          Every successfully imported contact will be added to this group. A contact can belong to multiple groups.
        </p>

        <label className="flex items-start gap-2 text-sm">
          <input
            type="radio"
            className="mt-1"
            checked={groupMode === 'existing'}
            onChange={() => setGroupMode('existing')}
            disabled={groups.length === 0}
          />
          <span className="flex-1">
            <span className="block font-medium text-foreground">Use an existing group</span>
            <select
              className="mt-1.5 flex h-9 w-full rounded-md border border-border bg-background px-3 text-sm shadow-sm disabled:opacity-50"
              value={selectedGroupId}
              disabled={groupMode !== 'existing' || groups.length === 0}
              onChange={(event) => setSelectedGroupId(event.target.value)}
            >
              {groups.length === 0 ? <option value="">No groups yet</option> : null}
              {groups.map((group) => (
                <option key={group.id} value={group.id}>
                  {group.name} ({group.contactCount})
                </option>
              ))}
            </select>
          </span>
        </label>

        <label className="flex items-start gap-2 text-sm">
          <input
            type="radio"
            className="mt-1"
            checked={groupMode === 'new'}
            onChange={() => setGroupMode('new')}
          />
          <span className="flex-1">
            <span className="block font-medium text-foreground">Create a new group</span>
            <Input
              className="mt-1.5"
              autoComplete="off"
              placeholder="e.g. Newsletter subscribers"
              value={newGroupName}
              disabled={groupMode !== 'new'}
              onChange={(event) => setNewGroupName(event.target.value)}
            />
          </span>
        </label>
      </CardContent>
      <CardFooter className="flex gap-2">
        <Button type="button" onClick={onNext} disabled={!canNext || busy}>
          {busy ? 'Preparing preview…' : 'Next: preview'}
        </Button>
        <Button type="button" variant="ghost" onClick={onBack} disabled={busy}>
          Back
        </Button>
      </CardFooter>
    </Card>
  );
}

function SummaryBadges({ result }: { result: ImportResult }) {
  return (
    <div className="flex flex-wrap gap-2">
      <Badge variant="success">{result.summary.created} to create</Badge>
      <Badge variant="neutral">{result.summary.updated} to update</Badge>
      <Badge variant="neutral">{result.summary.skipped} duplicate in file</Badge>
      <Badge variant={result.summary.invalid > 0 ? 'danger' : 'neutral'}>{result.summary.invalid} invalid</Badge>
    </div>
  );
}

function InvalidRowsTable({ rows }: { rows: ImportRowError[] }) {
  if (rows.length === 0) return null;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <p className="text-xs font-medium uppercase text-muted-foreground">Invalid rows ({rows.length})</p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => downloadCsv('invalid-contacts.csv', buildInvalidRowsCsv(rows))}
        >
          <Download className="h-3.5 w-3.5" />
          Download invalid rows
        </Button>
      </div>
      <div className="max-h-64 overflow-auto rounded-lg border border-border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">Row</th>
              <th className="px-3 py-2 font-medium">Name</th>
              <th className="px-3 py-2 font-medium">Phone</th>
              <th className="px-3 py-2 font-medium">Reason</th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, 200).map((row) => (
              <tr key={row.rowIndex} className="border-t border-border">
                <td className="px-3 py-2 text-muted-foreground">{row.rowIndex + 1}</td>
                <td className="px-3 py-2">{row.name ?? '—'}</td>
                <td className="px-3 py-2 text-muted-foreground">{row.phone ?? '—'}</td>
                <td className="px-3 py-2 text-muted-foreground">{row.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function PreviewStep({
  result,
  onBack,
  onConfirm,
  busy,
}: {
  result: ImportResult;
  onBack: () => void;
  onConfirm: () => void;
  busy: boolean;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Preview — {result.groupName}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">
        <p className="text-sm text-muted-foreground">
          Nothing has been imported yet. Review the summary below, then confirm to write these {result.totalRows}{' '}
          rows.
        </p>
        <SummaryBadges result={result} />
        <InvalidRowsTable rows={result.invalidRows} />
      </CardContent>
      <CardFooter className="flex gap-2">
        <Button type="button" onClick={onConfirm} disabled={busy}>
          {busy ? 'Importing…' : 'Confirm import'}
        </Button>
        <Button type="button" variant="ghost" onClick={onBack} disabled={busy}>
          Back
        </Button>
      </CardFooter>
    </Card>
  );
}

function ResultStep({ result }: { result: ImportResult }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <CheckCircle2 className="h-5 w-5 text-emerald-500" />
          Import complete — {result.groupName}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">
        <SummaryBadges result={result} />
        <InvalidRowsTable rows={result.invalidRows} />
      </CardContent>
      <CardFooter className="flex gap-2">
        <Link href="/contacts">
          <Button type="button">Done</Button>
        </Link>
        <Link href="/contacts/import">
          <Button type="button" variant="outline">
            Import another file
          </Button>
        </Link>
      </CardFooter>
    </Card>
  );
}
