import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ContactSummary } from '@cloudvision/shared';
import { NewMessageDialog } from './new-message-dialog';

const CONTACT: ContactSummary = {
  id: 'contact-1',
  waId: '15551239999',
  displayName: 'Jane Reviewer',
  email: null,
  pictureUrl: null,
  companyName: null,
  city: null,
  tags: [],
  notes: null,
  conversationId: 'conv-1',
  customerServiceWindowOpen: true,
  lastMessageAt: null,
  lastContactedAt: null,
  createdAt: new Date().toISOString(),
};

function mockFetch(contactsByQuery: Record<string, ContactSummary[]> = {}) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/api/backend/contacts')) {
      const params = new URL(url, 'http://localhost').searchParams;
      const search = params.get('search') ?? '';
      const contacts = contactsByQuery[search] ?? [];
      return { ok: true, json: async () => ({ contacts }) } as Response;
    }
    return { ok: true, json: async () => ({}) } as Response;
  });
}

function renderDialog(fetchImpl: ReturnType<typeof mockFetch>) {
  vi.stubGlobal('fetch', fetchImpl);
  const onSent = vi.fn();
  const onClose = vi.fn();
  render(
    <NewMessageDialog canSendTemplate={false} canSendFreeform onSent={onSent} onClose={onClose} />,
  );
  return { onSent, onClose };
}

function getNumberInput(): HTMLInputElement {
  return screen.getByPlaceholderText('923001234567') as HTMLInputElement;
}

describe('NewMessageDialog — phone number input', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lets the user type a complete number digit by digit without the field being replaced or locked', async () => {
    const user = userEvent.setup();
    renderDialog(mockFetch());

    const input = getNumberInput();
    await user.type(input, '9');
    // The very first keystroke must not swap the editable input away for a
    // "confirmed" summary view — this was the exact bug being fixed.
    expect(getNumberInput()).toBe(input);
    expect(getNumberInput().value).toBe('9');

    await user.type(input, '23001234567');
    expect(getNumberInput().value).toBe('923001234567');
    // Still just a plain editable input, never auto-collapsed or replaced.
    expect(screen.queryByText('Change')).not.toBeInTheDocument();
  });

  it('supports pasting a full number in one action', async () => {
    const user = userEvent.setup();
    renderDialog(mockFetch());

    const input = getNumberInput();
    await user.click(input);
    await user.paste('923001234567');

    expect(getNumberInput().value).toBe('923001234567');
  });

  it('does not show a validation error while a number is still partial/incomplete', async () => {
    const user = userEvent.setup();
    renderDialog(mockFetch());

    const input = getNumberInput();
    await user.type(input, '92300');

    expect(screen.queryByText(/complete whatsapp number/i)).not.toBeInTheDocument();
    expect(input).toHaveAttribute('aria-invalid', 'false');
  });

  it('shows an inline validation error only once the field is left with an incomplete/invalid value', async () => {
    const user = userEvent.setup();
    renderDialog(mockFetch());

    const input = getNumberInput();
    await user.type(input, '92300');
    await user.tab(); // blur

    expect(await screen.findByText(/complete whatsapp number/i)).toBeInTheDocument();
    expect(getNumberInput()).toHaveAttribute('aria-invalid', 'true');
  });

  it('never auto-submits, auto-selects, or closes on partial input — the Change/confirmed view never appears for a new number', async () => {
    const user = userEvent.setup();
    renderDialog(mockFetch());

    const input = getNumberInput();
    await user.type(input, '923001234567');

    // Even with a fully valid number typed, nothing auto-confirms; the
    // search box for existing contacts must still be present and usable.
    expect(screen.getByPlaceholderText('Search existing contacts…')).toBeInTheDocument();
    expect(screen.queryByText('Change')).not.toBeInTheDocument();
  });

  it('lets the user select an existing contact from search results', async () => {
    const user = userEvent.setup();
    renderDialog(mockFetch({ Jane: [CONTACT] }));

    const search = screen.getByPlaceholderText('Search existing contacts…');
    await user.type(search, 'Jane');

    const result = await screen.findByText('Jane Reviewer');
    await user.click(result);

    const confirmed = await screen.findByText('Change');
    expect(confirmed).toBeInTheDocument();
    expect(screen.getByText('+15551239999')).toBeInTheDocument();
    // The raw number/search inputs are replaced by the confirmed summary.
    expect(screen.queryByPlaceholderText('923001234567')).not.toBeInTheDocument();
  });

  it('typing in the number field does not get overwritten by a stale search result, and vice versa', async () => {
    const user = userEvent.setup();
    renderDialog(mockFetch({ Jane: [CONTACT] }));

    const search = screen.getByPlaceholderText('Search existing contacts…');
    await user.type(search, 'Jane');
    await screen.findByText('Jane Reviewer');

    const input = getNumberInput();
    await user.type(input, '923001234567');

    // Search results are independent of the typed number — neither field
    // clobbers the other, and no selection happens just from typing.
    expect(getNumberInput().value).toBe('923001234567');
    expect(screen.getByPlaceholderText('Search existing contacts…')).toHaveValue('Jane');
    expect(screen.queryByText('Change')).not.toBeInTheDocument();
  });

  it('lets the user switch back from a selected contact to entering a new number', async () => {
    const user = userEvent.setup();
    renderDialog(mockFetch({ Jane: [CONTACT] }));

    const search = screen.getByPlaceholderText('Search existing contacts…');
    await user.type(search, 'Jane');
    const result = await screen.findByText('Jane Reviewer');
    await user.click(result);
    await screen.findByText('Change');

    await user.click(screen.getByText('Change'));

    // Back to an empty, fully editable new-number entry state.
    const input = getNumberInput();
    expect(input.value).toBe('');
    expect(screen.getByPlaceholderText('Search existing contacts…')).toHaveValue('');

    await user.type(input, '923001234567');
    expect(getNumberInput().value).toBe('923001234567');
  });
});
