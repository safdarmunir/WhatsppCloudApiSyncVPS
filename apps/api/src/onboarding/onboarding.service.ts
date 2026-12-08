import { Injectable } from '@nestjs/common';
import type { OnboardingStep, SubscriptionStatus } from '@cloudvision/database';
import type { OnboardingStatus } from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { loadEnv } from '../env';

interface OnboardingFacts {
  emailVerified: boolean;
  subscriptionStatus: SubscriptionStatus | null;
  planCode: string | null;
  planName: string | null;
  rejectionReason: string | null;
  whatsappConnected: boolean;
}

/**
 * `whatsappConnected` is deliberately not consulted here — WhatsApp
 * connection is not part of onboarding (see rule 10 of the Milestone 2
 * admin-approval spec): it is optional and only reachable after dashboard
 * access is already granted.
 *
 * The EMAIL_VERIFICATION gate itself is mode-dependent. In the default
 * `manual` mode (no real email provider integrated — see
 * ../email/email-provider.ts) it is never allowed to block a customer: a
 * production signup with no way to click a verification link would
 * otherwise dead-end at this step forever. `emailVerifiedAt` is still left
 * null in that case — `facts.emailVerified` keeps reporting the true state
 * so the frontend can show "Email verification will be completed during
 * account approval," and AdminService.approveWorkspace guarantees a
 * workspace can never reach COMPLETED with an unverified owner (it
 * atomically verifies on approval if still unset). In `smtp` mode (not yet
 * backed by a real transport, but reserved for when one exists), the gate
 * behaves as before: a genuinely unverified account stays on this step.
 */
function computeStep(
  facts: Pick<OnboardingFacts, 'emailVerified' | 'subscriptionStatus'>,
  emailVerificationMode: 'manual' | 'smtp',
): OnboardingStep {
  const emailGateSatisfied = facts.emailVerified || emailVerificationMode === 'manual';
  if (!emailGateSatisfied) return 'EMAIL_VERIFICATION';
  if (!facts.subscriptionStatus) return 'PLAN_SELECTION';
  if (facts.subscriptionStatus === 'PENDING_APPROVAL' || facts.subscriptionStatus === 'REJECTED') {
    return 'PENDING_APPROVAL';
  }
  return 'COMPLETED';
}

/**
 * Server-authoritative onboarding checklist. `currentStep` is always
 * derived from real underlying facts (email verified, subscription status)
 * — recomputeStep is the only writer of OnboardingProgress.currentStep, and
 * it is never driven by client-supplied input. This is what makes skipping
 * a required step (in particular, admin approval) impossible from the
 * frontend or a hand-crafted API call: there is no "advance to step X"
 * endpoint to call in the first place, and no self-service path from
 * PENDING_APPROVAL to COMPLETED at all — only a SUPER_ADMIN approve action
 * can do that (see AdminService.approveWorkspace).
 */
@Injectable()
export class OnboardingService {
  public constructor(private readonly prisma: PrismaService) {}

  public async getStatus(
    organizationId: string | null,
    companyId: string | null,
    bypass: boolean,
  ): Promise<OnboardingStatus> {
    if (bypass || !organizationId || !companyId) {
      return {
        currentStep: 'COMPLETED',
        completedAt: null,
        bypassed: true,
        suspended: false,
        emailVerified: true,
        subscriptionStatus: null,
        planCode: null,
        planName: null,
        rejectionReason: null,
        whatsappConnected: false,
      };
    }

    const facts = await this.computeFacts(organizationId, companyId);
    const progressExists = await this.prisma.onboardingProgress.findUnique({
      where: { organizationId_companyId: { organizationId, companyId } },
      select: { id: true },
    });

    if (!progressExists) {
      // Fails open: a pre-existing workspace with no progress row (legacy
      // data predating this system) is treated as already complete, never
      // forced into onboarding retroactively.
      return { currentStep: 'COMPLETED', completedAt: null, bypassed: false, suspended: false, ...facts };
    }

    // Self-heals on every read, not just when an explicit action calls
    // recomputeStep directly — this is what lets a change to the gating
    // rules (e.g. switching EMAIL_VERIFICATION_MODE, or this fix's
    // "manual mode never blocks" change) unstick an already-signed-up
    // customer immediately, with no data migration needed.
    const currentStep = await this.recomputeStep(organizationId, companyId);
    const progress = await this.prisma.onboardingProgress.findUnique({
      where: { organizationId_companyId: { organizationId, companyId } },
      select: { completedAt: true },
    });

    return {
      currentStep,
      completedAt: progress?.completedAt?.toISOString() ?? null,
      bypassed: false,
      suspended: facts.subscriptionStatus === 'SUSPENDED',
      ...facts,
    };
  }

  public async recomputeStep(organizationId: string, companyId: string): Promise<OnboardingStep> {
    const [facts, existing] = await Promise.all([
      this.computeFacts(organizationId, companyId),
      this.prisma.onboardingProgress.findUnique({
        where: { organizationId_companyId: { organizationId, companyId } },
      }),
    ]);
    const env = loadEnv();
    const nextStep = computeStep(facts, env.EMAIL_VERIFICATION_MODE);
    if (!existing) return nextStep;

    await this.prisma.onboardingProgress.update({
      where: { id: existing.id },
      data: {
        currentStep: nextStep,
        completedAt: nextStep === 'COMPLETED' ? (existing.completedAt ?? new Date()) : existing.completedAt,
      },
    });
    return nextStep;
  }

  private async computeFacts(organizationId: string, companyId: string): Promise<OnboardingFacts> {
    const company = await this.prisma.company.findUnique({
      where: { organizationId_id: { organizationId, id: companyId } },
      select: { createdById: true },
    });
    const ownerUserId = company?.createdById ?? null;

    const [owner, subscription, connection] = await Promise.all([
      ownerUserId
        ? this.prisma.user.findUnique({ where: { id: ownerUserId }, select: { emailVerifiedAt: true } })
        : Promise.resolve(null),
      this.prisma.workspaceSubscription.findUnique({
        where: { organizationId_companyId: { organizationId, companyId } },
        include: { plan: true },
      }),
      this.prisma.whatsAppConnection.findUnique({
        where: { organizationId_companyId: { organizationId, companyId } },
      }),
    ]);

    return {
      emailVerified: Boolean(owner?.emailVerifiedAt),
      subscriptionStatus: subscription?.status ?? null,
      planCode: subscription?.plan.code ?? null,
      planName: subscription?.plan.name ?? null,
      rejectionReason: subscription?.rejectionReason ?? null,
      whatsappConnected: connection?.status === 'CONNECTED',
    };
  }
}
