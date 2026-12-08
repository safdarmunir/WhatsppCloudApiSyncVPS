import * as React from 'react';
import { render, screen, waitFor } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

jest.mock('expo-router', () => ({
  router: { push: jest.fn() },
  useLocalSearchParams: jest.fn(),
  useFocusEffect: jest.fn(),
}));

jest.mock('expo-web-browser', () => ({ openBrowserAsync: jest.fn() }));

jest.mock('../../src/api/endpoints', () => ({
  templatesApi: { listTemplates: jest.fn(), refreshTemplate: jest.fn() },
  campaignsApi: { listCampaigns: jest.fn(), getCampaign: jest.fn(), getCampaignReport: jest.fn() },
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { templatesApi, campaignsApi } = require('../../src/api/endpoints');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { useLocalSearchParams } = require('expo-router');

import TemplatesScreen from '../../app/(app)/(tabs)/more/templates';
import CampaignsListScreen from '../../app/(app)/(tabs)/campaigns/index';
import CampaignDetailScreen from '../../app/(app)/(tabs)/campaigns/[campaignId]';

async function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return await render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

describe('Templates list', () => {
  beforeEach(() => jest.clearAllMocks());

  it('loads and renders templates with their status', async () => {
    templatesApi.listTemplates.mockResolvedValue({
      templates: [
        {
          id: 't1',
          connectionId: 'conn1',
          metaTemplateId: 'meta1',
          name: 'order_confirmation',
          language: 'en_US',
          category: 'UTILITY',
          status: 'APPROVED',
          components: [],
          statusReason: null,
          lastSyncedAt: new Date().toISOString(),
          createdAt: new Date().toISOString(),
        },
      ],
    });

    await renderWithQuery(<TemplatesScreen />);
    await waitFor(() => expect(screen.getByTestId('template-t1')).toBeTruthy());
    expect(screen.getByText('order_confirmation')).toBeTruthy();
    expect(screen.getByText('Approved')).toBeTruthy();
  });

  it('shows an empty state with no templates', async () => {
    templatesApi.listTemplates.mockResolvedValue({ templates: [] });
    await renderWithQuery(<TemplatesScreen />);
    await waitFor(() => expect(screen.getByTestId('empty-state')).toBeTruthy());
  });
});

describe('Campaigns list', () => {
  beforeEach(() => jest.clearAllMocks());

  it('loads and renders campaigns with status + recipient counts', async () => {
    campaignsApi.listCampaigns.mockResolvedValue({
      campaigns: [
        {
          id: 'camp1',
          channel: 'WHATSAPP',
          name: 'August Promo',
          status: 'RUNNING',
          groupId: 'g1',
          groupName: 'VIP Customers',
          totalRecipients: 120,
          eligibleRecipients: 118,
          createdAt: new Date().toISOString(),
          scheduledAt: null,
          startedAt: new Date().toISOString(),
          completedAt: null,
        },
      ],
      total: 1,
      page: 1,
      pageSize: 20,
    });

    await renderWithQuery(<CampaignsListScreen />);
    await waitFor(() => expect(screen.getByTestId('campaign-camp1')).toBeTruthy());
    expect(screen.getByText('August Promo')).toBeTruthy();
  });
});

describe('Campaign detail/report', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useLocalSearchParams.mockReturnValue({ campaignId: 'camp1' });
  });

  it('loads campaign detail and its recipient report', async () => {
    campaignsApi.getCampaign.mockResolvedValue({
      campaign: {
        id: 'camp1',
        channel: 'WHATSAPP',
        name: 'August Promo',
        status: 'COMPLETED',
        groupId: 'g1',
        groupName: 'VIP Customers',
        totalRecipients: 2,
        eligibleRecipients: 2,
        createdAt: new Date().toISOString(),
        scheduledAt: null,
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        connectionId: 'conn1',
        templateId: 'tpl1',
        templateName: 'order_confirmation',
        templateLanguage: 'en_US',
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
        createdByUserId: 'u1',
        pausedAt: null,
        cancelledAt: null,
        updatedAt: new Date().toISOString(),
      },
    });
    campaignsApi.getCampaignReport.mockResolvedValue({
      report: {
        campaignId: 'camp1',
        campaignName: 'August Promo',
        channel: 'WHATSAPP',
        status: 'COMPLETED',
        totalRecipients: 2,
        eligibleRecipients: 2,
        excludedRecipients: 0,
        counts: { SENT: 2, DELIVERED: 1 },
        recipients: {
          items: [
            {
              id: 'r1',
              contactId: 'c1',
              contactName: 'Ada Lovelace',
              destination: '+15551230001',
              status: 'DELIVERED',
              metaMessageId: 'wamid.1',
              failureReason: null,
              queuedAt: new Date().toISOString(),
              sentAt: new Date().toISOString(),
              deliveredAt: new Date().toISOString(),
              readAt: null,
              openedAt: null,
              clickedAt: null,
              bouncedAt: null,
              failedAt: null,
              unsubscribedAt: null,
            },
          ],
          total: 1,
          page: 1,
          pageSize: 50,
        },
      },
    });

    await renderWithQuery(<CampaignDetailScreen />);
    await waitFor(() => expect(screen.getByText('August Promo')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('recipient-r1')).toBeTruthy());
    expect(screen.getByText('Ada Lovelace')).toBeTruthy();
  });
});
