import { ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma, type Contact } from '@cloudvision/database';
import { PrismaService } from '../prisma/prisma.service';

/**
 * The single place `Plan.contactLimit` is enforced. Every outbound/manual
 * path that can bring a *new* contact into a workspace goes through this
 * service — manual create, CSV import, inbox "start conversation" and
 * template sends (including the public /v1 API, which delegates to those
 * same two services). Nothing else counts or compares contacts against a
 * plan.
 *
 * Three rules shape everything below:
 *
 *  1. Only *creation* is limited. Reading, editing, messaging and deleting
 *     existing contacts stay available to an over-quota workspace, so a
 *     workspace that has outgrown its plan is never locked out of the data
 *     it already has.
 *  2. A workspace with no subscription/plan row is unlimited — the same
 *     legacy convention CampaignsService.assertUnderCampaignLimit and
 *     TeamService.assertUnderTeamMemberLimit already use.
 *  3. Inbound Meta webhooks never call this service. A customer messaging
 *     the business must always land, so an inbound-created contact is
 *     allowed to push a workspace past its limit (see
 *     WebhooksService.processInboundMessage).
 */

/** Stable machine-readable code carried on every quota denial. */
export const CONTACT_LIMIT_REACHED = 'contact_limit_reached';

/**
 * First key of the per-workspace advisory lock, so contact-quota locks can
 * never collide with another feature's advisory locks. Arbitrary constant.
 */
const CONTACT_QUOTA_LOCK_NAMESPACE = 1129270868;

/**
 * Interactive-transaction budget for a locked write. Generous because the
 * CSV import commits up to 5,000 rows in one `createMany` while holding the
 * lock; `maxWait` is how long a concurrent writer queues for its turn.
 */
const LOCK_TIMEOUT_MS = 20_000;
const LOCK_MAX_WAIT_MS = 15_000;

type QuotaReader = Pick<Prisma.TransactionClient, 'workspaceSubscription' | 'contact'>;

/** Usage against the plan: reported by `snapshot`, and echoed in a denial's error `details`. */
export interface ContactQuotaSnapshot {
  /** `null` when the workspace has no subscription/plan row — unlimited. */
  limit: number | null;
  used: number;
  remaining: number | null;
}

export interface FindOrCreateContactParams {
  organizationId: string;
  companyId: string;
  /** Digits only, no leading `+` — matches the `Contact.waId` column. */
  waId: string;
  /** Only ever applied to a brand-new contact; an existing name is never overwritten. */
  displayName?: string | null;
  createdByUserId?: string | null;
}

/**
 * FNV-1a, truncated to a signed 32-bit integer so it fits Postgres `int4`.
 * Computed here rather than with Postgres `hashtext` so the lock key does
 * not depend on an undocumented server function. A hash collision between
 * two workspaces only makes them share a lock (slightly more
 * serialization); it can never let either exceed its own limit, because the
 * count inside the lock is always workspace-scoped.
 */
function hash32(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash | 0;
}

function contactLimitReached(
  snapshot: ContactQuotaSnapshot,
  requested: number,
): ForbiddenException {
  const { limit, used, remaining } = snapshot;
  const message =
    requested === 1
      ? `Your plan allows up to ${limit?.toLocaleString('en-US')} contacts and this workspace already has ${used.toLocaleString('en-US')} — upgrade your plan to add more.`
      : `This would add ${requested.toLocaleString('en-US')} new contacts, but your plan allows up to ${limit?.toLocaleString('en-US')} and this workspace already has ${used.toLocaleString('en-US')} (${(remaining ?? 0).toLocaleString('en-US')} remaining) — upgrade your plan or remove contacts first.`;
  return new ForbiddenException({
    statusCode: 403,
    code: CONTACT_LIMIT_REACHED,
    message,
    details: { limit, used, remaining, requested },
  });
}

/**
 * True for the denial this service raises. Lets a caller that already
 * translates `ForbiddenException` into something domain-specific (the
 * public API's text-send path maps it to "customer service window closed")
 * pass a quota denial through untouched.
 */
export function isContactLimitError(error: unknown): boolean {
  if (!(error instanceof ForbiddenException)) return false;
  const body = error.getResponse();
  return (
    typeof body === 'object' &&
    body !== null &&
    (body as { code?: unknown }).code === CONTACT_LIMIT_REACHED
  );
}

@Injectable()
export class ContactQuotaService {
  public constructor(private readonly prisma: PrismaService) {}

  /**
   * Where the workspace stands right now — powers the Contacts page's usage
   * indicator. Read-only and unlocked.
   *
   * `used` can exceed `limit` (inbound contacts are never refused), so
   * `remaining` is floored at 0 rather than going negative.
   */
  public async snapshot(
    organizationId: string,
    companyId: string,
    db: QuotaReader = this.prisma,
  ): Promise<ContactQuotaSnapshot> {
    const [limit, used] = await Promise.all([
      this.readLimit(db, organizationId, companyId),
      db.contact.count({ where: { organizationId, companyId } }),
    ]);
    if (limit === null) return { limit: null, used, remaining: null };
    return { limit, used, remaining: Math.max(0, limit - used) };
  }

  /**
   * Throws unless `requested` brand-new contacts fit. Unlocked, so two
   * callers racing here can both pass — only `createWithinQuota` /
   * `findOrCreateContact` are authoritative. Use this for previews and
   * pre-flight checks, such as the CSV import's dry run, which must surface
   * an over-quota file at Preview rather than at Confirm.
   */
  public async assertCapacity(
    organizationId: string,
    companyId: string,
    requested: number,
    db: QuotaReader = this.prisma,
  ): Promise<void> {
    if (requested <= 0) return;
    const limit = await this.readLimit(db, organizationId, companyId);
    if (limit === null) return;

    const used = await db.contact.count({ where: { organizationId, companyId } });
    if (used + requested <= limit) return;
    throw contactLimitReached({ limit, used, remaining: Math.max(0, limit - used) }, requested);
  }

  /**
   * Reserves `requested` contact slots and runs `write` with them held.
   *
   * The count and the insert happen in one transaction that holds a
   * per-workspace advisory lock, so concurrent creators queue instead of
   * each reading the same pre-insert count. See the class doc for the
   * guarantee this does and does not provide.
   */
  public async createWithinQuota<T>(
    organizationId: string,
    companyId: string,
    requested: number,
    write: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.withWorkspaceLock(organizationId, companyId, async (tx) => {
      await this.assertCapacity(organizationId, companyId, requested, tx);
      return write(tx);
    });
  }

  /**
   * The send paths' primitive: returns the workspace's existing contact for
   * `waId` if there is one (free — no quota interaction at all, which is
   * what keeps an over-quota workspace able to message the contacts it
   * already has), otherwise creates it against the plan's limit.
   */
  public async findOrCreateContact(params: FindOrCreateContactParams): Promise<Contact> {
    const { organizationId, companyId, waId } = params;
    const where = { organizationId_companyId_waId: { organizationId, companyId, waId } };

    const existing = await this.prisma.contact.findUnique({ where });
    if (existing) return existing;

    return this.withWorkspaceLock(organizationId, companyId, async (tx) => {
      // Re-read under the lock and *before* the quota check: a concurrent
      // request (or an inbound webhook, which never takes this lock) may
      // have created this exact contact in the meantime, and reaching an
      // already-existing contact must never be refused for quota.
      const raced = await tx.contact.findUnique({ where });
      if (raced) return raced;

      await this.assertCapacity(organizationId, companyId, 1, tx);

      try {
        return await tx.contact.create({
          data: {
            organizationId,
            companyId,
            waId,
            displayName: params.displayName ?? null,
            createdByUserId: params.createdByUserId ?? null,
          },
        });
      } catch (error) {
        // An inbound webhook can still commit this waId between the re-read
        // above and this insert. The contact exists either way, so return
        // it rather than failing a send that is now perfectly valid.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          const created = await tx.contact.findUnique({ where });
          if (created) return created;
        }
        throw error;
      }
    });
  }

  private async readLimit(
    db: QuotaReader,
    organizationId: string,
    companyId: string,
  ): Promise<number | null> {
    const subscription = await db.workspaceSubscription.findUnique({
      where: { organizationId_companyId: { organizationId, companyId } },
      select: { plan: { select: { contactLimit: true } } },
    });
    return subscription?.plan?.contactLimit ?? null;
  }

  private async withWorkspaceLock<T>(
    organizationId: string,
    companyId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    const key = hash32(`${organizationId}:${companyId}`);
    return this.prisma.$transaction(
      async (tx) => {
        // Transaction-scoped: released on commit or rollback, so a failed
        // write can never strand the workspace's contact creation.
        // `$executeRaw`, not `$queryRaw` — the function returns `void`,
        // which Prisma cannot deserialize as a result column.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CONTACT_QUOTA_LOCK_NAMESPACE}::int4, ${key}::int4)`;
        return fn(tx);
      },
      { timeout: LOCK_TIMEOUT_MS, maxWait: LOCK_MAX_WAIT_MS },
    );
  }
}
