import type { LucideIcon } from 'lucide-react';
import { Card } from '@cloudvision/ui';

export interface StatCardProps {
  icon: LucideIcon;
  label: string;
  value: number | string | null;
  subtitle?: string;
  iconClassName?: string;
}

function formatValue(value: number | string | null): string {
  if (value === null) return '—';
  return typeof value === 'number' ? value.toLocaleString() : value;
}

export function StatCard({ icon: Icon, label, value, subtitle, iconClassName }: StatCardProps) {
  return (
    <Card className="flex h-full flex-col gap-3 p-4">
      <span
        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-emerald-50 text-emerald-600 ${iconClassName ?? ''}`}
      >
        <Icon className="h-5 w-5" />
      </span>
      <div className="space-y-0.5">
        <p className="text-2xl font-semibold tracking-tight text-foreground">{formatValue(value)}</p>
        <p className="text-sm font-medium text-muted-foreground">{label}</p>
        {subtitle ? <p className="text-xs text-muted-foreground/80">{subtitle}</p> : null}
      </div>
    </Card>
  );
}
