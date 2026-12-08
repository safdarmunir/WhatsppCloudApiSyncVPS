import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  CampaignAudiencePreview,
  CampaignDetail,
  GroupSummary,
  TemplateSummary,
  WhatsAppConnectionSummary,
  WhatsAppVariableMapping,
} from '@cloudvision/shared';
import type { TemplateRequirements } from '@/lib/template-requirements';
import { WhatsAppCampaignWizard, initializeVariableMapping, isVariableMappingComplete } from './whatsapp-campaign-wizard';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

// ---------------------------------------------------------------------------
// Pure helper tests — the root-cause fix, isolated from rendering.
// ---------------------------------------------------------------------------

const TWO_VAR_REQUIREMENTS: TemplateRequirements = {
  headerNeedsText: false,
  bodyParamCount: 2,
  buttonParams: [],
};

describe('initializeVariableMapping', () => {
  it('fills every body slot the template requires with the visible default when nothing was set — this is the fix: a default the UI shows but the user never touched is no longer a hole', () => {
    const result = initializeVariableMapping({}, TWO_VAR_REQUIREMENTS);
    expect(result.body).toEqual([
      { type: 'contact_field', field: 'name' },
      { type: 'contact_field', field: 'name' },
    ]);
  });

  it('preserves {{1}} -> body[0], {{2}} -> body[1] ordering when only the second variable was explicitly set', () => {
    const mapping: WhatsAppVariableMapping = {
      body: [undefined as never, { type: 'contact_field', field: 'companyName' }],
    };
    const result = initializeVariableMapping(mapping, TWO_VAR_REQUIREMENTS);
    expect(result.body).toEqual([
      { type: 'contact_field', field: 'name' },
      { type: 'contact_field', field: 'companyName' },
    ]);
  });

  it('never overwrites an already-set value, including a value at index 0', () => {
    const mapping: WhatsAppVariableMapping = {
      body: [
        { type: 'contact_field', field: 'email' },
        { type: 'contact_field', field: 'companyName' },
      ],
    };
    const result = initializeVariableMapping(mapping, TWO_VAR_REQUIREMENTS);
    expect(result.body).toEqual([
      { type: 'contact_field', field: 'email' },
      { type: 'contact_field', field: 'companyName' },
    ]);
  });

  it('self-heals a previously-corrupted draft where body[0] was saved as null', () => {
    const mapping: WhatsAppVariableMapping = {
      body: [null as never, { type: 'contact_field', field: 'companyName' }],
    };
    const result = initializeVariableMapping(mapping, TWO_VAR_REQUIREMENTS);
    expect(result.body?.[0]).toEqual({ type: 'contact_field', field: 'name' });
  });

  it('drops a stale body entry left over from a previously-selected template with more variables', () => {
    const mapping: WhatsAppVariableMapping = {
      body: [
        { type: 'contact_field', field: 'name' },
        { type: 'contact_field', field: 'companyName' },
        { type: 'contact_field', field: 'city' },
      ],
    };
    const result = initializeVariableMapping(mapping, TWO_VAR_REQUIREMENTS);
    expect(result.body).toHaveLength(2);
  });
});

describe('isVariableMappingComplete', () => {
  it('is false when a required body slot is missing', () => {
    expect(isVariableMappingComplete({}, TWO_VAR_REQUIREMENTS)).toBe(false);
  });

  it('is false when a static source has an empty/whitespace-only value', () => {
    const mapping: WhatsAppVariableMapping = {
      body: [{ type: 'static', value: '   ' }, { type: 'contact_field', field: 'companyName' }],
    };
    expect(isVariableMappingComplete(mapping, TWO_VAR_REQUIREMENTS)).toBe(false);
  });

  it('is true once every slot has a complete source', () => {
    const mapping: WhatsAppVariableMapping = {
      body: [{ type: 'contact_field', field: 'name' }, { type: 'contact_field', field: 'companyName' }],
    };
    expect(isVariableMappingComplete(mapping, TWO_VAR_REQUIREMENTS)).toBe(true);
  });

  it('is true after running the incomplete mapping through initializeVariableMapping', () => {
    const filled = initializeVariableMapping({}, TWO_VAR_REQUIREMENTS);
    expect(isVariableMappingComplete(filled, TWO_VAR_REQUIREMENTS)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Full wizard interaction tests — exercise the real selects/state/payload.
// ---------------------------------------------------------------------------

const GROUP: GroupSummary = {
  id: 'group-1',
  name: 'VIP customers',
  description: null,
  contactCount: 42,
  createdAt: new Date().toISOString(),
};

const TEMPLATE: TemplateSummary = {
  id: 'template-1',
  connectionId: 'connection-1',
  metaTemplateId: 'meta-template-1',
  name: 'order_update',
  language: 'en_US',
  category: 'UTILITY',
  status: 'APPROVED',
  components: [{ type: 'BODY', text: 'Hi {{1}}, this is an update from {{2}}.' }],
  statusReason: null,
  lastSyncedAt: new Date().toISOString(),
  createdAt: new Date().toISOString(),
};

function makeCampaign(overrides: Partial<CampaignDetail> = {}): CampaignDetail {
  return {
    id: 'campaign-1',
    channel: 'WHATSAPP',
    name: 'Order updates',
    status: 'DRAFT',
    groupId: GROUP.id,
    groupName: GROUP.name,
    totalRecipients: 0,
    eligibleRecipients: 0,
    createdAt: new Date().toISOString(),
    scheduledAt: null,
    startedAt: null,
    completedAt: null,
    connectionId: null,
    templateId: TEMPLATE.id,
    templateName: TEMPLATE.name,
    templateLanguage: TEMPLATE.language,
    headerMediaUrl: null,
    variableMapping: null,
    testPhoneNumber: null,
    emailSenderId: null,
    fromName: null,
    fromEmail: null,
    replyTo: null,
    subject: null,
    previewText: null,
    htmlContent: null,
    testRecipientEmail: null,
    sendRatePerMinute: null,
    createdByUserId: null,
    pausedAt: null,
    cancelledAt: null,
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

const PREVIEW: CampaignAudiencePreview = {
  groupId: GROUP.id,
  groupName: GROUP.name,
  totalContacts: 42,
  eligibleRecipients: 40,
  excludedRecipients: 2,
  sampleEligible: [],
  sampleExcluded: [],
};

function jsonResponse(data: unknown): Response {
  return { ok: true, json: async () => data } as Response;
}

interface PatchCall {
  path: string;
  body: Record<string, unknown>;
}

const CONNECTED_CONNECTION: WhatsAppConnectionSummary = {
  id: 'connection-1',
  connectionMethod: 'MANUAL',
  status: 'CONNECTED',
  metaBusinessId: null,
  wabaId: 'waba-1',
  phoneNumberId: 'phone-1',
  displayPhoneNumber: '+15550001111',
  verifiedDisplayName: 'Test Business',
  qualityRating: null,
  hasAccessToken: true,
  maskedAccessTokenHint: null,
  tokenExpiresAt: null,
  webhookSubscriptionStatus: 'ACTIVE',
  lastMetaApiSuccessAt: null,
  lastWebhookAt: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

function createFetchMock(campaign: CampaignDetail, patchCalls: PatchCall[], sendCalls: string[]) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';

    if (url.endsWith('/audience-preview') && method === 'POST') {
      return jsonResponse({ preview: PREVIEW });
    }
    if (url.endsWith('/send') && method === 'POST') {
      sendCalls.push(url);
      return jsonResponse({ campaign });
    }
    if (url.endsWith('/test') && method === 'POST') {
      return jsonResponse({ ok: true });
    }
    if (/\/api\/backend\/campaigns\/[^/]+$/.test(url) && method === 'PATCH') {
      const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
      patchCalls.push({ path: url, body });
      return jsonResponse({ campaign });
    }
    return jsonResponse({});
  });
}

/** Renders the single-page wizard already carrying a saved DRAFT with a template selected — no step navigation needed, the variable chips are visible immediately. */
function renderWizard(options: { connection?: WhatsAppConnectionSummary | null } = {}) {
  const campaign = makeCampaign();
  const patchCalls: PatchCall[] = [];
  const sendCalls: string[] = [];
  const fetchMock = createFetchMock(campaign, patchCalls, sendCalls);
  vi.stubGlobal('fetch', fetchMock);

  const user = userEvent.setup();
  render(
    <WhatsAppCampaignWizard
      groups={[GROUP]}
      templates={[TEMPLATE]}
      connection={options.connection ?? null}
      initialCampaign={campaign}
    />,
  );

  return { user, patchCalls, sendCalls };
}

function getVariableSlot(label: string): HTMLElement {
  return document.querySelector(`[data-variable-slot="${label}"]`) as HTMLElement;
}

/** Clicks the named field chip ("Name" | "Phone" | "Email" | "Company" | "City" | "Custom text") inside one variable slot. */
async function pickChip(user: ReturnType<typeof userEvent.setup>, slotLabel: string, chipLabel: string) {
  const slot = getVariableSlot(slotLabel);
  await user.click(within(slot).getByRole('button', { name: chipLabel }));
}

function getVariableRowTextbox(label: string): HTMLInputElement {
  return within(getVariableSlot(label)).getByRole('textbox') as HTMLInputElement;
}

function latestVariableMappingPatch(patchCalls: PatchCall[]): WhatsAppVariableMapping | undefined {
  const call = [...patchCalls].reverse().find((c) => 'variableMapping' in c.body);
  return call?.body.variableMapping as WhatsAppVariableMapping | undefined;
}

describe('WhatsAppCampaignWizard — single-page variable chips', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the variable chips immediately — no step navigation required', async () => {
    renderWizard();
    expect(await screen.findByText('Body variable {{1}}')).toBeInTheDocument();
    expect(screen.getByText('Body variable {{2}}')).toBeInTheDocument();
    // Defaults are visibly selected as soon as the template loads.
    expect(within(getVariableSlot('Body variable {{1}}')).getByRole('button', { name: 'Name' })).toHaveClass('border-primary');
    expect(within(getVariableSlot('Body variable {{2}}')).getByRole('button', { name: 'Name' })).toHaveClass('border-primary');
  });

  it('serializes the visible default selections into the payload when Save Draft is clicked without touching any chip', async () => {
    const { user, patchCalls } = renderWizard();
    await screen.findByText('Body variable {{1}}');

    await user.click(screen.getByRole('button', { name: 'Save Draft' }));

    expect(latestVariableMappingPatch(patchCalls)).toEqual({
      body: [
        { type: 'contact_field', field: 'name' },
        { type: 'contact_field', field: 'name' },
      ],
    });
  });

  it('reproduces and fixes the exact reported bug: only body[1] is touched, body[0] keeps its visible default instead of becoming null', async () => {
    const { user, patchCalls } = renderWizard();
    await screen.findByText('Body variable {{1}}');

    await pickChip(user, 'Body variable {{2}}', 'Company');
    // body[0] ({{1}}) is deliberately never touched — it must still be
    // serialized using the default the UI already showed.
    await user.click(screen.getByRole('button', { name: 'Save Draft' }));

    const payload = latestVariableMappingPatch(patchCalls);
    expect(payload).toEqual({
      body: [
        { type: 'contact_field', field: 'name' },
        { type: 'contact_field', field: 'companyName' },
      ],
    });
    // Never a hole/null — this is exactly what previously 400'd.
    expect(payload?.body?.[0]).not.toBeNull();
    expect(payload?.body?.[0]).not.toBeUndefined();
  });

  it('preserves {{1}} -> body[0] / {{2}} -> body[1] ordering when both variables are explicitly changed', async () => {
    const { user, patchCalls } = renderWizard();
    await screen.findByText('Body variable {{1}}');

    await pickChip(user, 'Body variable {{1}}', 'Email');
    await pickChip(user, 'Body variable {{2}}', 'City');
    await user.click(screen.getByRole('button', { name: 'Save Draft' }));

    expect(latestVariableMappingPatch(patchCalls)).toEqual({
      body: [
        { type: 'contact_field', field: 'email' },
        { type: 'contact_field', field: 'city' },
      ],
    });
  });

  it('changing a field, then changing it again, still serializes the final selection correctly', async () => {
    const { user, patchCalls } = renderWizard();
    await screen.findByText('Body variable {{1}}');

    await pickChip(user, 'Body variable {{1}}', 'City');
    await pickChip(user, 'Body variable {{1}}', 'Email');
    await pickChip(user, 'Body variable {{1}}', 'Name'); // back to the original default
    await pickChip(user, 'Body variable {{2}}', 'Company');

    await user.click(screen.getByRole('button', { name: 'Save Draft' }));

    expect(latestVariableMappingPatch(patchCalls)).toEqual({
      body: [
        { type: 'contact_field', field: 'name' },
        { type: 'contact_field', field: 'companyName' },
      ],
    });
  });

  it('Custom text switches a slot to static and captures typed text', async () => {
    const { user, patchCalls } = renderWizard();
    await screen.findByText('Body variable {{1}}');

    await pickChip(user, 'Body variable {{1}}', 'Custom text');
    await user.type(getVariableRowTextbox('Body variable {{1}}'), 'CloudVision');
    await user.click(screen.getByRole('button', { name: 'Save Draft' }));

    expect(latestVariableMappingPatch(patchCalls)).toEqual({
      body: [
        { type: 'static', value: 'CloudVision' },
        { type: 'contact_field', field: 'name' },
      ],
    });
  });

  it('blocks Send Campaign and shows a Required marker when a variable is left incomplete (static text with no value)', async () => {
    const { user, sendCalls } = renderWizard({ connection: CONNECTED_CONNECTION });
    await screen.findByText('Body variable {{1}}');

    await pickChip(user, 'Body variable {{1}}', 'Custom text');
    // The text input is left blank — an incomplete static source.

    await user.click(screen.getByRole('button', { name: 'Send Campaign' }));

    expect(within(getVariableSlot('Body variable {{1}}')).getByText('Required')).toBeInTheDocument();
    expect(await screen.findByText('Fix the highlighted fields before continuing.')).toBeInTheDocument();
    // Never actually sent.
    expect(sendCalls).toHaveLength(0);
  });

  it('lets the user recover from an incomplete mapping and successfully send once every slot is filled', async () => {
    const { user, sendCalls } = renderWizard({ connection: CONNECTED_CONNECTION });
    await screen.findByText('Body variable {{1}}');

    await pickChip(user, 'Body variable {{1}}', 'Custom text');
    await user.click(screen.getByRole('button', { name: 'Send Campaign' }));
    await screen.findByText('Fix the highlighted fields before continuing.');

    await user.type(getVariableRowTextbox('Body variable {{1}}'), 'CloudVision');
    await user.click(screen.getByRole('button', { name: 'Send Campaign' }));

    await vi.waitFor(() => expect(sendCalls).toHaveLength(1));
  });
});
