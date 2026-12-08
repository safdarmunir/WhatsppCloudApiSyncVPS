import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { OutboundMessageUsage } from '@cloudvision/shared';
import { OutboundUsageMeter } from './outbound-usage-meter';

const LIMIT_REACHED = /Outbound message limit reached/i;
const NEAR_LIMIT = /close to this month/i;

function usage(over: Partial<OutboundMessageUsage> = {}): OutboundMessageUsage {
  return {
    used: 742,
    limit: 1000,
    remaining: 258,
    resetAt: '2026-10-01T00:00:00.000Z',
    planLimit: 1000,
    additionalAllowance: 0,
    ...over,
  };
}

describe('OutboundUsageMeter', () => {
  it('29. renders used, limit and remaining, comma-grouped, with the reset date', () => {
    render(<OutboundUsageMeter usage={usage()} />);

    expect(screen.getByText('742 / 1,000')).toBeInTheDocument();
    expect(screen.getByText(/used this month/)).toBeInTheDocument();
    expect(screen.getByText(/258 remaining/)).toBeInTheDocument();
    expect(screen.getByText(/Resets Oct 1/)).toBeInTheDocument();
    expect(screen.queryByText(LIMIT_REACHED)).not.toBeInTheDocument();
    expect(screen.queryByText(NEAR_LIMIT)).not.toBeInTheDocument();
  });

  it('30. warns from 80% of the allowance, without claiming the limit is reached', () => {
    render(<OutboundUsageMeter usage={usage({ used: 800, remaining: 200 })} />);

    expect(screen.getByText(NEAR_LIMIT)).toBeInTheDocument();
    expect(screen.queryByText(LIMIT_REACHED)).not.toBeInTheDocument();
  });

  it('stays quiet just below the warning threshold', () => {
    render(<OutboundUsageMeter usage={usage({ used: 799, remaining: 201 })} />);
    expect(screen.queryByText(NEAR_LIMIT)).not.toBeInTheDocument();
  });

  it('31. shows the reached-limit message exactly at the limit', () => {
    render(<OutboundUsageMeter usage={usage({ used: 1000, remaining: 0 })} />);

    expect(screen.getByText('1,000 / 1,000')).toBeInTheDocument();
    expect(screen.getByText(LIMIT_REACHED)).toBeInTheDocument();
    // The softer nudge would be noise next to the hard message.
    expect(screen.queryByText(NEAR_LIMIT)).not.toBeInTheDocument();
  });

  it('32. never renders a negative remainder or overflows the bar after a downgrade', () => {
    // A plan downgrade can leave used > limit; the API floors remaining at 0.
    render(
      <OutboundUsageMeter
        usage={{
          used: 1400,
          limit: 1000,
          remaining: 0,
          resetAt: '2026-10-01T00:00:00.000Z',
          planLimit: 1000,
          additionalAllowance: 0,
        }}
      />,
    );

    expect(screen.getByText('1,400 / 1,000')).toBeInTheDocument();
    expect(screen.getByText(/0 remaining/)).toBeInTheDocument();
    expect(screen.queryByText(/-\d/)).not.toBeInTheDocument();
    expect(screen.getByText(LIMIT_REACHED)).toBeInTheDocument();

    const bar = screen.getByRole('progressbar').firstElementChild as HTMLElement;
    expect(bar.style.width).toBe('100%');
  });

  it('shows a plain count with no bar when the workspace is unlimited', () => {
    render(
      <OutboundUsageMeter
        usage={{
          used: 25_000,
          limit: null,
          remaining: null,
          resetAt: '2026-10-01T00:00:00.000Z',
          planLimit: null,
          additionalAllowance: 0,
        }}
      />,
    );

    expect(screen.getByText(/25,000 sent this month/)).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.queryByText(LIMIT_REACHED)).not.toBeInTheDocument();
  });

  it('shows the plan/additional breakdown when a SUPER_ADMIN has granted extra capacity', () => {
    render(
      <OutboundUsageMeter
        usage={usage({
          used: 1200,
          limit: 1500,
          remaining: 300,
          planLimit: 1000,
          additionalAllowance: 500,
        })}
      />,
    );

    expect(screen.getByText('1,200 / 1,500')).toBeInTheDocument();
    expect(
      screen.getByText(/Plan allowance: 1,000 · Additional allowance: 500/),
    ).toBeInTheDocument();
  });

  it('hides the breakdown when there is no additional allowance', () => {
    render(<OutboundUsageMeter usage={usage()} />);
    expect(screen.queryByText(/Additional allowance/)).not.toBeInTheDocument();
  });

  it('degrades gracefully when resetAt is unparseable', () => {
    render(<OutboundUsageMeter usage={usage({ resetAt: 'not-a-date' })} />);
    expect(screen.getByText('742 / 1,000')).toBeInTheDocument();
    expect(screen.queryByText(/Resets/)).not.toBeInTheDocument();
  });
});
