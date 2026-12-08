import { TrendingUp } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@cloudvision/ui';

const PERIODS = ['Day', 'Week', 'Month'] as const;

export function AudienceGrowthCard() {
  return (
    <Card>
      <CardHeader className="flex-row items-start justify-between gap-4 space-y-0">
        <div>
          <CardTitle>Audience Growth</CardTitle>
          <CardDescription>New contacts added over time.</CardDescription>
        </div>
        <div className="flex shrink-0 items-center gap-1 rounded-lg border border-border bg-muted/50 p-1">
          {PERIODS.map((period, index) => (
            <span
              key={period}
              className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                index === 1 ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground'
              }`}
            >
              {period}
            </span>
          ))}
        </div>
      </CardHeader>
      <CardContent>
        <div
          className="relative flex h-56 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border text-center"
          style={{
            backgroundImage:
              'linear-gradient(to top, transparent 24%, var(--color-border) 24%, var(--color-border) 25%, transparent 25%), linear-gradient(to right, transparent 24%, var(--color-border) 24%, var(--color-border) 25%, transparent 25%)',
            backgroundSize: '25% 25%',
            backgroundPosition: 'bottom left',
          }}
        >
          <span className="flex h-9 w-9 items-center justify-center rounded-full bg-emerald-50 text-emerald-600">
            <TrendingUp className="h-4 w-4" />
          </span>
          <p className="text-sm font-medium text-foreground">No growth data yet</p>
          <p className="max-w-xs text-xs text-muted-foreground">
            This chart fills in automatically once contacts start growing.
          </p>
        </div>
      </CardContent>
    </Card>
  );
}
