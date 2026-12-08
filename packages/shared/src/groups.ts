export interface GroupSummary {
  id: string;
  name: string;
  description: string | null;
  contactCount: number;
  createdAt: string;
}

export interface ImportRowError {
  rowIndex: number;
  name: string | null;
  phone: string | null;
  reason: string;
}

export interface ImportRowSample {
  rowIndex: number;
  name: string | null;
  phone: string;
  /** Only present for updated-existing-contact rows — which fields actually changed. */
  changedFields?: string[];
}

/**
 * Returned by both the Preview step (`dryRun: true`, nothing was written)
 * and the final Import step (`dryRun: false`) — same shape either way, see
 * importContactsSchema. `groupId` is null during a dry run when the group
 * choice is `mode: 'new'` (the group is never created until the real
 * import commits).
 */
export interface ImportResult {
  groupId: string | null;
  groupName: string;
  totalRows: number;
  summary: {
    created: number;
    updated: number;
    skipped: number;
    invalid: number;
  };
  invalidRows: ImportRowError[];
  sampleCreated: ImportRowSample[];
  sampleUpdated: ImportRowSample[];
}

/**
 * Which contacts in a group are usable for a future WhatsApp vs. Email
 * campaign. Computed live at request time, never stored — see
 * GroupsService.getCampaignEligibility. Contacts without a valid phone
 * number are structurally impossible in this schema (Contact.waId is
 * required), so `whatsapp.excluded` today only ever reflects opted-out
 * contacts.
 */
export interface CampaignEligibility {
  groupId: string;
  groupName: string;
  totalContacts: number;
  whatsapp: { eligible: number; excluded: number };
  email: { eligible: number; excluded: number };
}
