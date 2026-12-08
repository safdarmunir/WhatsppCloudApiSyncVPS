import { Badge } from '@cloudvision/ui';
import type { CampaignAudienceSampleContact } from '@cloudvision/shared';

export interface AudienceSampleListsProps {
  sampleEligible: CampaignAudienceSampleContact[];
  sampleExcluded: CampaignAudienceSampleContact[];
}

function SampleRow({ contact }: { contact: CampaignAudienceSampleContact }) {
  return (
    <li className="flex items-center justify-between gap-3 py-1">
      <span className="text-foreground">{contact.displayName ?? 'Unnamed contact'}</span>
      <span className="text-muted-foreground">{contact.destination ?? '—'}</span>
      {contact.exclusionReason ? <span className="text-xs text-destructive">{contact.exclusionReason}</span> : null}
    </li>
  );
}

/** Shown on the wizard's Audience step — a bounded sample, not the full list. See CampaignAudienceService.SAMPLE_SIZE. */
export function AudienceSampleLists({ sampleEligible, sampleExcluded }: AudienceSampleListsProps) {
  if (sampleEligible.length === 0 && sampleExcluded.length === 0) return null;

  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {sampleEligible.length > 0 ? (
        <div>
          <Badge variant="success">Sample eligible</Badge>
          <ul className="mt-2 divide-y divide-border text-sm">
            {sampleEligible.map((contact) => (
              <SampleRow key={contact.id} contact={contact} />
            ))}
          </ul>
        </div>
      ) : null}
      {sampleExcluded.length > 0 ? (
        <div>
          <Badge variant="warning">Sample excluded</Badge>
          <ul className="mt-2 divide-y divide-border text-sm">
            {sampleExcluded.map((contact) => (
              <SampleRow key={contact.id} contact={contact} />
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
