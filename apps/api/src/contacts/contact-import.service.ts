import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type Contact } from '@cloudvision/database';
import type { ImportContactsInput, ImportResult, ImportRowSample } from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { ContactQuotaService } from '../entitlements/contact-quota.service';
import { normalizePhone } from './phone-normalizer';

export interface ProcessImportParams {
  organizationId: string;
  companyId: string;
  actorUserId: string;
  input: ImportContactsInput;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface ClassifiedRow {
  rowIndex: number;
  name: string | null;
  waId: string;
  email: string | null;
  picture: string | null;
  company: string | null;
  city: string | null;
}

/**
 * The only fields a re-import is ever allowed to touch on an existing
 * contact match ("safe fields") — never `tags`, `notes`, conversations,
 * messages, or group memberships already present from other imports. Each
 * entry maps the row's field name to the Contact column it writes; an
 * empty/blank cell in the uploaded file always leaves the existing value
 * untouched (no field here is ever set to `null`/empty on an update).
 */
const SAFE_FIELD_MAP: ReadonlyArray<{
  rowField: 'name' | 'email' | 'picture' | 'company' | 'city';
  contactField: 'displayName' | 'email' | 'pictureUrl' | 'companyName' | 'city';
}> = [
  { rowField: 'name', contactField: 'displayName' },
  { rowField: 'email', contactField: 'email' },
  { rowField: 'picture', contactField: 'pictureUrl' },
  { rowField: 'company', contactField: 'companyName' },
  { rowField: 'city', contactField: 'city' },
];

function buildUpdateData(candidate: ClassifiedRow): Prisma.ContactUpdateInput {
  const data: Prisma.ContactUpdateInput = {};
  for (const { rowField, contactField } of SAFE_FIELD_MAP) {
    const value = candidate[rowField];
    if (value) {
      (data as Record<string, unknown>)[contactField] = value;
    }
  }
  return data;
}

function changedFields(candidate: ClassifiedRow, existing: Contact): string[] {
  return SAFE_FIELD_MAP.filter(({ rowField, contactField }) => {
    const value = candidate[rowField];
    return Boolean(value) && value !== existing[contactField];
  }).map(({ rowField }) => rowField);
}

/**
 * Powers both the wizard's Preview step (`dryRun: true`, nothing is
 * written) and the final Import step (`dryRun: false`) — both run this
 * exact same normalize -> dedup -> classify pipeline, so the preview counts
 * can never drift from the real result; only the final "write to the
 * database" branch differs.
 */
@Injectable()
export class ContactImportService {
  public constructor(
    private readonly prisma: PrismaService,
    private readonly contactQuota: ContactQuotaService,
  ) {}

  public async processImport(params: ProcessImportParams): Promise<ImportResult> {
    const { organizationId, companyId, actorUserId, input } = params;
    const { rows, group, dryRun } = input;

    const company = await this.prisma.company.findUnique({
      where: { organizationId_id: { organizationId, id: companyId } },
      select: { country: true },
    });

    // --- Pass 1: normalize phone, validate email, split invalid rows out. ---
    const invalidRows: ImportResult['invalidRows'] = [];
    const candidates: ClassifiedRow[] = [];

    rows.forEach((row, index) => {
      const normalized = normalizePhone(row.phone, company?.country ?? null);
      if (!normalized) {
        invalidRows.push({
          rowIndex: index,
          name: row.name?.trim() || null,
          phone: row.phone?.trim() || null,
          reason: 'Missing or unrecognized phone number — could not determine a valid international number.',
        });
        return;
      }

      const trimmedEmail = row.email?.trim();
      // An invalid email never invalidates the row — it's simply omitted,
      // per "validate email only when an email value exists."
      const email = trimmedEmail && EMAIL_REGEX.test(trimmedEmail) ? trimmedEmail.toLowerCase() : null;

      candidates.push({
        rowIndex: index,
        name: row.name?.trim() || null,
        waId: normalized.waId,
        email,
        picture: row.picture?.trim() || null,
        company: row.company?.trim() || null,
        city: row.city?.trim() || null,
      });
    });

    // --- Pass 2: in-file duplicate phones -> skipped (only the first occurrence is processed). ---
    const firstOccurrenceByPhone = new Map<string, ClassifiedRow>();
    let skippedCount = 0;
    for (const candidate of candidates) {
      if (firstOccurrenceByPhone.has(candidate.waId)) {
        skippedCount += 1;
      } else {
        firstOccurrenceByPhone.set(candidate.waId, candidate);
      }
    }
    const uniqueCandidates = [...firstOccurrenceByPhone.values()];

    // --- Pass 3: split into create vs. update against existing contacts. ---
    const existingContacts = uniqueCandidates.length
      ? await this.prisma.contact.findMany({
          where: { organizationId, companyId, waId: { in: uniqueCandidates.map((c) => c.waId) } },
        })
      : [];
    const existingByWaId = new Map(existingContacts.map((c) => [c.waId, c]));

    const toCreate = uniqueCandidates.filter((c) => !existingByWaId.has(c.waId));
    const toUpdate = uniqueCandidates.filter((c) => existingByWaId.has(c.waId));

    const sampleCreated: ImportRowSample[] = toCreate
      .slice(0, 10)
      .map((c) => ({ rowIndex: c.rowIndex, name: c.name, phone: c.waId }));
    const sampleUpdated: ImportRowSample[] = toUpdate.slice(0, 10).map((c) => ({
      rowIndex: c.rowIndex,
      name: c.name,
      phone: c.waId,
      changedFields: changedFields(c, existingByWaId.get(c.waId)!),
    }));

    // Resolve/verify the group in both dry-run and commit — a bogus or
    // cross-tenant groupId must surface here, not surprise the user only
    // once they click "Confirm import" after already seeing a preview.
    let groupId: string | null = null;
    let groupName: string;
    if (group.mode === 'existing') {
      const existingGroup = await this.prisma.group.findUnique({
        where: { organizationId_companyId_id: { organizationId, companyId, id: group.groupId } },
      });
      if (!existingGroup) {
        throw new NotFoundException('Selected group not found in this workspace.');
      }
      groupId = existingGroup.id;
      groupName = existingGroup.name;
    } else {
      groupName = group.name;
    }

    // Quota is charged for `toCreate` only — rows that matched an existing
    // contact are updates and consume nothing, so re-importing a file a
    // workspace already holds always succeeds. Deliberately checked in the
    // dry run too: an over-quota file has to surface at Preview, not after
    // the user clicks Confirm. importContactsSchema's max(5000) rows is a
    // separate, unrelated technical cap and is untouched by this.
    await this.contactQuota.assertCapacity(organizationId, companyId, toCreate.length);

    const summary = {
      created: toCreate.length,
      updated: toUpdate.length,
      skipped: skippedCount,
      invalid: invalidRows.length,
    };

    if (!dryRun) {
      if (group.mode === 'new') {
        try {
          const created = await this.prisma.group.create({
            data: { organizationId, companyId, name: group.name, createdByUserId: actorUserId },
          });
          groupId = created.id;
          groupName = created.name;
        } catch (error) {
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
            throw new ConflictException(
              `A group named "${group.name}" already exists in this workspace — select it instead.`,
            );
          }
          throw error;
        }
      }

      if (toCreate.length > 0) {
        // Re-checked under the workspace's contact-quota lock: the
        // pre-flight assert above is unlocked, so this is the authoritative
        // one that a concurrent import or send cannot slip past.
        await this.contactQuota.createWithinQuota(organizationId, companyId, toCreate.length, (tx) =>
          tx.contact.createMany({
            data: toCreate.map((c) => ({
              organizationId,
              companyId,
              waId: c.waId,
              displayName: c.name,
              email: c.email,
              pictureUrl: c.picture,
              companyName: c.company,
              city: c.city,
              createdByUserId: actorUserId,
            })),
            skipDuplicates: true,
          }),
        );
      }

      // Batch the update loop (Prisma has no bulk-upsert-with-varying-data
      // primitive) so a large re-import batch doesn't serialize one round
      // trip at a time.
      const BATCH_SIZE = 50;
      for (let i = 0; i < toUpdate.length; i += BATCH_SIZE) {
        const batch = toUpdate.slice(i, i + BATCH_SIZE);
        await Promise.all(
          batch.map((c) =>
            this.prisma.contact.update({
              where: { id: existingByWaId.get(c.waId)!.id },
              data: buildUpdateData(c),
            }),
          ),
        );
      }

      const allTouchedWaIds = [...toCreate, ...toUpdate].map((c) => c.waId);
      if (allTouchedWaIds.length > 0 && groupId) {
        const touchedContacts = await this.prisma.contact.findMany({
          where: { organizationId, companyId, waId: { in: allTouchedWaIds } },
          select: { id: true },
        });
        await this.prisma.contactGroup.createMany({
          data: touchedContacts.map((c) => ({
            organizationId,
            companyId,
            contactId: c.id,
            groupId: groupId!,
            addedByUserId: actorUserId,
          })),
          skipDuplicates: true,
        });
      }
    }

    return {
      groupId,
      groupName,
      totalRows: rows.length,
      summary,
      invalidRows,
      sampleCreated,
      sampleUpdated,
    };
  }
}
