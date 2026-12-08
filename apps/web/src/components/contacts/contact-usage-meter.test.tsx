import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { ContactUsageSummary } from '@cloudvision/shared';
import { ContactUsageMeter } from './contact-usage-meter';

const LIMIT_REACHED = 'Contact limit reached. Upgrade your plan to add new contacts.';
const NEAR_LIMIT = /close to your plan/i;

function usage(over: Partial<ContactUsageSummary> = {}): ContactUsageSummary {
  return { used: 342, limit: 5000, remaining: 4658, ...over };
}

describe('ContactUsageMeter', () => {
  it('shows used, limit and remaining with comma-grouped numbers', () => {
    render(<ContactUsageMeter usage={usage()} />);

    expect(screen.getByText('342 of 5,000')).toBeInTheDocument();
    expect(screen.getByText(/4,658 remaining/)).toBeInTheDocument();
    expect(screen.queryByText(LIMIT_REACHED)).not.toBeInTheDocument();
    expect(screen.queryByText(NEAR_LIMIT)).not.toBeInTheDocument();
  });

  it('warns once usage reaches 80% of the plan, without claiming the limit is reached', () => {
    render(<ContactUsageMeter usage={usage({ used: 4000, remaining: 1000 })} />);

    expect(screen.getByText(NEAR_LIMIT)).toBeInTheDocument();
    expect(screen.queryByText(LIMIT_REACHED)).not.toBeInTheDocument();
  });

  it('stays quiet just below the warning threshold', () => {
    render(<ContactUsageMeter usage={usage({ used: 3999, remaining: 1001 })} />);
    expect(screen.queryByText(NEAR_LIMIT)).not.toBeInTheDocument();
  });

  it('shows the upgrade message exactly at the limit', () => {
    render(<ContactUsageMeter usage={usage({ used: 5000, remaining: 0 })} />);

    expect(screen.getByText('5,000 of 5,000')).toBeInTheDocument();
    expect(screen.getByText(LIMIT_REACHED)).toBeInTheDocument();
    // The "nearly there" nudge would be noise next to the hard message.
    expect(screen.queryByText(NEAR_LIMIT)).not.toBeInTheDocument();
  });

  it('renders an over-limit workspace honestly — inbound contacts can push usage past the plan', () => {
    // The API floors `remaining` at 0; the meter must never render a
    // negative remainder or overflow its bar.
    render(<ContactUsageMeter usage={{ used: 5230, limit: 5000, remaining: 0 }} />);

    expect(screen.getByText('5,230 of 5,000')).toBeInTheDocument();
    expect(screen.getByText(/0 remaining/)).toBeInTheDocument();
    expect(screen.queryByText(/-\d/)).not.toBeInTheDocument();
    expect(screen.getByText(LIMIT_REACHED)).toBeInTheDocument();

    const bar = screen.getByRole('progressbar').firstElementChild as HTMLElement;
    expect(bar.style.width).toBe('100%');
  });

  it('shows a plain count with no bar or warning when the workspace is unlimited', () => {
    render(<ContactUsageMeter usage={{ used: 12500, limit: null, remaining: null }} />);

    expect(screen.getByText('12,500 contacts')).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.queryByText(LIMIT_REACHED)).not.toBeInTheDocument();
  });

  it('singularizes a workspace with exactly one contact', () => {
    render(<ContactUsageMeter usage={{ used: 1, limit: null, remaining: null }} />);
    expect(screen.getByText('1 contact')).toBeInTheDocument();
  });
});
