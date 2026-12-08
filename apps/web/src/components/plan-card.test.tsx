import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { PlanSummary } from '@cloudvision/shared';
import { PlanCard } from './plan-card';

function plan(overrides: Partial<PlanSummary> = {}): PlanSummary {
  return {
    id: 'plan-1',
    name: 'Professional',
    code: 'professional',
    description: 'For growing teams that need more contacts, messages, and seats.',
    monthlyPrice: '7500.00',
    yearlyPrice: '75000.00',
    currency: 'PKR',
    teamMemberLimit: 5,
    whatsappNumberLimit: 2,
    contactLimit: 15000,
    monthlyOutboundMessageLimit: 5000,
    campaignLimit: 5,
    aiAgentEnabled: true,
  automationLimit: 5,
    maxRecipientsPerCampaign: 2000,
    monthlyWhatsappCampaignSends: 5,
    apiAccessEnabled: true,
    monthlyApiRequestLimit: 10000,
    webhooksEnabled: true,
    webhookSubscriptionLimit: 2,
    isActive: true,
    sortOrder: 1,
    ...overrides,
  };
}

describe('PlanCard', () => {
  it('renders every limit from the plan it is given, comma-grouped', () => {
    render(<PlanCard plan={plan()} footer={<button type="button">Select</button>} />);

    const features = within(screen.getByRole('list'))
      .getAllByRole('listitem')
      .map((item) => item.textContent);

    expect(features).toEqual([
      '5 team members',
      '2 WhatsApp numbers',
      '15,000 contacts',
      '5,000 outbound messages/mo',
      '5 campaigns',
      '5 automations',
      // Only listed when the plan actually includes it.
      'AI Agent with knowledge base',
    ]);
  });

  it('omits the AI Agent line for a plan that does not include it', () => {
    render(<PlanCard plan={plan({ aiAgentEnabled: false })} footer={<button type="button">Select</button>} />);
    expect(screen.queryByText('AI Agent with knowledge base')).not.toBeInTheDocument();
  });

  it('singularizes a limit of one and keeps zero limits visible', () => {
    render(
      <PlanCard
        plan={plan({ whatsappNumberLimit: 1, campaignLimit: 0, automationLimit: 0 })}
        footer={<button type="button">Select</button>}
      />,
    );

    expect(screen.getByText('1 WhatsApp number')).toBeInTheDocument();
    expect(screen.getByText('0 campaigns')).toBeInTheDocument();
    expect(screen.getByText('0 automations')).toBeInTheDocument();
  });

  it('formats PKR and USD prices from the plan currency', () => {
    const { rerender } = render(
      <PlanCard plan={plan()} footer={<button type="button">Select</button>} />,
    );
    expect(screen.getByText('Rs. 7,500')).toBeInTheDocument();
    expect(screen.getByText('or Rs. 75,000 / year')).toBeInTheDocument();

    rerender(
      <PlanCard
        plan={plan({ currency: 'USD', monthlyPrice: '249.00', yearlyPrice: '2490.00' })}
        footer={<button type="button">Select</button>}
      />,
    );
    expect(screen.getByText('$249')).toBeInTheDocument();
    expect(screen.getByText('or $2490 / year')).toBeInTheDocument();
  });

  it('shows the badge only when highlighted, without resizing the card', () => {
    const { rerender, container } = render(
      <PlanCard plan={plan()} footer={<button type="button">Select</button>} />,
    );
    expect(screen.queryByText('Most Popular')).not.toBeInTheDocument();

    rerender(
      <PlanCard
        plan={plan()}
        highlighted
        badgeLabel="Most Popular"
        footer={<button type="button">Select</button>}
      />,
    );
    expect(screen.getByText('Most Popular')).toBeInTheDocument();

    // Emphasis is border/background only — no scale/width/height override.
    const card = container.firstElementChild as HTMLElement;
    expect(card.className).toContain('border-primary/60');
    expect(card.className).not.toMatch(/\bscale-|\bw-\[|\blg:col-span-/);
  });
});
