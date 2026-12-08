import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type CompanyMembership } from '@cloudvision/database';
import {
  hashPassword,
  roleRank,
  type CreateTeamMemberInput,
  type MembershipRole,
  type TeamMemberSummary,
  type TeamMemberWorkspace,
  type TeamStatsSummary,
  type UpdateTeamMemberInput,
} from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { WorkspacesService } from '../workspaces/workspaces.service';

export interface CreateTeamMemberParams {
  organizationId: string;
  actorUserId: string;
  input: CreateTeamMemberInput;
}

export interface UpdateTeamMemberParams {
  organizationId: string;
  companyId: string;
  actorUserId: string;
  /**
   * The acting user's own resolved role in THIS workspace, taken from the
   * session-derived RequestActor — never from the request body. Used to
   * enforce the privilege ceiling below; a caller cannot inflate it.
   */
  actorRole: MembershipRole;
  targetUserId: string;
  input: UpdateTeamMemberInput;
}

/** Every new member starts here — see Step 7 decision log. Changed afterward via PATCH. */
const DEFAULT_MEMBER_ROLE = 'AGENT' as const;
const LAST_N_DAYS_FOR_STATS = 30;

@Injectable()
export class TeamService {
  public constructor(
    private readonly prisma: PrismaService,
    private readonly workspacesService: WorkspacesService,
  ) {}

  public async getStats(organizationId: string, companyId: string): Promise<TeamStatsSummary> {
    const thirtyDaysAgo = new Date(Date.now() - LAST_N_DAYS_FOR_STATS * 24 * 60 * 60 * 1000);

    const [totalMembers, last30DaysMembers, totalWorkspaces] = await Promise.all([
      this.prisma.companyMembership.count({ where: { organizationId, companyId, status: 'ACTIVE' } }),
      this.prisma.companyMembership.count({
        where: { organizationId, companyId, status: 'ACTIVE', createdAt: { gte: thirtyDaysAgo } },
      }),
      this.prisma.company.count({ where: { organizationId } }),
    ]);

    return { totalMembers, last30DaysMembers, totalWorkspaces };
  }

  /**
   * Preserves the shape/scope GET /team/members has always had (every
   * ACTIVE+SUSPENDED CompanyMembership for the current organizationId/
   * companyId) while adding phone/status/workspaces — SUSPENDED rows are
   * now included (previously only ACTIVE was ever possible, since nothing
   * could suspend a member before Step 7) so a suspended member can still
   * be found and reactivated from this same list.
   */
  public async listMembers(organizationId: string, companyId: string): Promise<TeamMemberSummary[]> {
    const memberships = await this.prisma.companyMembership.findMany({
      where: { organizationId, companyId },
      include: { user: true },
      orderBy: { createdAt: 'asc' },
    });
    if (memberships.length === 0) return [];

    const workspacesByUserId = await this.loadWorkspacesByUserId(
      organizationId,
      memberships.map((membership) => membership.userId),
    );

    return memberships.map((membership) => ({
      userId: membership.userId,
      email: membership.user.email,
      displayName: membership.user.displayName,
      phone: membership.user.phone,
      role: membership.role,
      status: membership.status,
      joinedAt: membership.createdAt.toISOString(),
      workspaces: workspacesByUserId.get(membership.userId) ?? [],
    }));
  }

  /**
   * Creates a User plus one CompanyMembership per selected workspace inside
   * a single transaction — no separate TeamMember model (see
   * packages/shared/src/team.ts). Every workspaceId is revalidated against
   * the *actor's own* accessible workspaces (WorkspacesService.
   * listWorkspaces) and pinned to this exact organizationId — never trusted
   * from the request alone. Plan.teamMemberLimit is enforced per target
   * workspace before anything is written.
   */
  public async createMember(params: CreateTeamMemberParams): Promise<TeamMemberSummary> {
    const { organizationId, actorUserId, input } = params;
    const email = input.email.trim().toLowerCase();
    const workspaceIds = Array.from(new Set(input.workspaceIds));

    const targetCompanyIds = await this.assertActorCanReachWorkspaces(organizationId, actorUserId, workspaceIds);
    for (const companyId of targetCompanyIds) {
      await this.assertUnderTeamMemberLimit(organizationId, companyId);
    }

    const passwordHash = await hashPassword(input.password);

    const createdUserId = await this.prisma.$transaction(async (tx) => {
      let user;
      try {
        user = await tx.user.create({
          data: {
            email,
            passwordHash,
            displayName: input.fullName,
            phone: input.phone ?? null,
            // Admin-created accounts never go through the public
            // signup/onboarding email-ownership step — there's nothing to
            // verify here, so this is set at creation rather than left
            // dangling in a permanently-unverified state.
            emailVerifiedAt: new Date(),
          },
        });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw new ConflictException('A user with this email already exists.');
        }
        throw error;
      }

      const orgMembership = await tx.organizationMembership.create({
        data: {
          organizationId,
          userId: user.id,
          role: DEFAULT_MEMBER_ROLE,
          status: 'ACTIVE',
          createdById: actorUserId,
        },
      });

      for (const companyId of targetCompanyIds) {
        await tx.companyMembership.create({
          data: {
            organizationId,
            companyId,
            organizationMembershipId: orgMembership.id,
            userId: user.id,
            role: DEFAULT_MEMBER_ROLE,
            status: 'ACTIVE',
            createdById: actorUserId,
          },
        });
      }

      return user.id;
    });

    return this.getMemberSummary(organizationId, targetCompanyIds[0]!, createdUserId);
  }

  /**
   * Edits the member's profile (User-level: displayName/phone) and/or their
   * role in the CURRENT workspace only (never another workspace's
   * membership — same scoping principle as suspend/reactivate). Optionally
   * grants additional workspaces (`addWorkspaceIds`) — additive only, see
   * updateTeamMemberSchema's own doc comment; it never removes access.
   */
  public async updateMember(params: UpdateTeamMemberParams): Promise<TeamMemberSummary> {
    const { organizationId, companyId, actorUserId, actorRole, targetUserId, input } = params;
    const membership = await this.requireMembership(organizationId, companyId, targetUserId);

    this.assertRoleChangeAllowed({
      actorUserId,
      actorRole,
      targetUserId,
      targetCurrentRole: membership.role,
      requestedRole: input.role,
    });

    const additionalCompanyIds = input.addWorkspaceIds?.length
      ? await this.assertActorCanReachWorkspaces(organizationId, actorUserId, Array.from(new Set(input.addWorkspaceIds)))
      : [];
    for (const companyId of additionalCompanyIds) {
      await this.assertUnderTeamMemberLimit(organizationId, companyId);
    }

    await this.prisma.$transaction(async (tx) => {
      if (input.displayName !== undefined || input.phone !== undefined) {
        await tx.user.update({
          where: { id: targetUserId },
          data: {
            ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
            ...(input.phone !== undefined ? { phone: input.phone } : {}),
          },
        });
      }

      if (input.role) {
        await tx.companyMembership.update({
          where: { id: membership.id },
          data: { role: input.role, updatedById: actorUserId },
        });
      }

      if (additionalCompanyIds.length > 0) {
        const orgMembership = await tx.organizationMembership.findUniqueOrThrow({
          where: { organizationId_userId: { organizationId, userId: targetUserId } },
        });
        for (const newCompanyId of additionalCompanyIds) {
          const existing = await tx.companyMembership.findUnique({
            where: {
              organizationId_companyId_userId: { organizationId, companyId: newCompanyId, userId: targetUserId },
            },
          });
          if (existing) {
            // Already a member — re-activate if it had been removed via
            // suspend, but never silently downgrade/duplicate.
            if (existing.status === 'SUSPENDED') {
              await tx.companyMembership.update({
                where: { id: existing.id },
                data: { status: 'ACTIVE', updatedById: actorUserId },
              });
            }
            continue;
          }
          await tx.companyMembership.create({
            data: {
              organizationId,
              companyId: newCompanyId,
              organizationMembershipId: orgMembership.id,
              userId: targetUserId,
              role: membership.role,
              status: 'ACTIVE',
              createdById: actorUserId,
            },
          });
        }
      }
    });

    return this.getMemberSummary(organizationId, companyId, targetUserId);
  }

  /**
   * Scoped to the current workspace's membership only (Step 7 decision) —
   * suspending someone here never touches their access to any other
   * workspace. Self-suspend is blocked: a lone COMPANY_ADMIN suspending
   * their own membership would lock themselves out of managing this
   * workspace (an ORGANIZATION_OWNER is unaffected by their own company
   * membership status — see resolveTenantContext — but a plain
   * COMPANY_ADMIN is not).
   */
  public async suspendMember(
    organizationId: string,
    companyId: string,
    actorUserId: string,
    targetUserId: string,
  ): Promise<TeamMemberSummary> {
    if (targetUserId === actorUserId) {
      throw new ForbiddenException('You cannot suspend your own membership.');
    }
    const membership = await this.requireMembership(organizationId, companyId, targetUserId);
    await this.prisma.companyMembership.update({
      where: { id: membership.id },
      data: { status: 'SUSPENDED', updatedById: actorUserId },
    });
    return this.getMemberSummary(organizationId, companyId, targetUserId);
  }

  public async reactivateMember(
    organizationId: string,
    companyId: string,
    actorUserId: string,
    targetUserId: string,
  ): Promise<TeamMemberSummary> {
    const membership = await this.requireMembership(organizationId, companyId, targetUserId);
    await this.prisma.companyMembership.update({
      where: { id: membership.id },
      data: { status: 'ACTIVE', updatedById: actorUserId },
    });
    return this.getMemberSummary(organizationId, companyId, targetUserId);
  }

  /**
   * Removes the member from exactly one workspace (deletes that
   * CompanyMembership row only) — never the User, never their other
   * workspace memberships, matching the no-hard-delete decision. The
   * target workspace need not be the caller's currently-selected one (the
   * "Workspaces" column can list any workspace in the org the member
   * belongs to), so it is revalidated the same way a newly-assigned
   * workspace would be: it must be one the actor themselves can reach.
   */
  public async removeFromWorkspace(
    organizationId: string,
    actorUserId: string,
    targetUserId: string,
    targetCompanyId: string,
  ): Promise<void> {
    if (targetUserId === actorUserId) {
      throw new ForbiddenException('You cannot remove your own workspace membership.');
    }
    await this.assertActorCanReachWorkspaces(organizationId, actorUserId, [targetCompanyId]);

    const membership = await this.prisma.companyMembership.findUnique({
      where: { organizationId_companyId_userId: { organizationId, companyId: targetCompanyId, userId: targetUserId } },
    });
    if (!membership) {
      throw new NotFoundException('This member does not belong to that workspace.');
    }
    await this.prisma.companyMembership.delete({ where: { id: membership.id } });
  }

  /**
   * The tenant-isolation core of every mutation: every companyId the
   * caller submits — at creation, when granting extra workspaces, or when
   * removing one — must be a workspace the ACTING user can themselves
   * reach (via WorkspacesService.listWorkspaces, the exact same authority
   * check the workspace-switcher itself uses) and must belong to this same
   * organizationId. A client-supplied companyId is never trusted past this
   * check.
   */
  private async assertActorCanReachWorkspaces(
    organizationId: string,
    actorUserId: string,
    companyIds: string[],
  ): Promise<string[]> {
    const accessible = await this.workspacesService.listWorkspaces(actorUserId);
    const accessibleByCompanyId = new Map(accessible.map((workspace) => [workspace.companyId, workspace]));

    for (const companyId of companyIds) {
      const workspace = accessibleByCompanyId.get(companyId);
      if (!workspace || workspace.organizationId !== organizationId) {
        throw new ForbiddenException('You do not have access to one or more of the selected workspaces.');
      }
    }
    return companyIds;
  }

  /** Mirrors CampaignsService.assertUnderCampaignLimit exactly: no subscription/plan on this workspace means no limit is enforced. */
  private async assertUnderTeamMemberLimit(organizationId: string, companyId: string): Promise<void> {
    const subscription = await this.prisma.workspaceSubscription.findUnique({
      where: { organizationId_companyId: { organizationId, companyId } },
      include: { plan: true },
    });
    if (!subscription?.plan) return;

    const existingCount = await this.prisma.companyMembership.count({
      where: { organizationId, companyId, status: 'ACTIVE' },
    });
    if (existingCount >= subscription.plan.teamMemberLimit) {
      throw new ForbiddenException(
        `Your plan allows up to ${subscription.plan.teamMemberLimit} team member(s) in this workspace — upgrade your plan to add more.`,
      );
    }
  }

  /**
   * Privilege ceiling for role changes (P1).
   *
   * TEAM_MANAGE bottoms out at COMPANY_ADMIN, so without this a
   * COMPANY_ADMIN could PATCH any membership — including their own — to
   * PLATFORM_OWNER (the highest rank in MEMBERSHIP_ROLES), or demote the
   * ORGANIZATION_OWNER who invited them. Three independent rules:
   *
   *  1. No self role-change at all. Mirrors the existing self-suspend block
   *     in suspendMember: a member must never be able to alter their own
   *     standing, in either direction.
   *  2. Never grant a role above the actor's own rank. Equal rank is
   *     allowed, so a COMPANY_ADMIN can still appoint another
   *     COMPANY_ADMIN — the normal delegation an admin is expected to do.
   *  3. Never modify a member who already outranks the actor, so a
   *     COMPANY_ADMIN cannot demote an ORGANIZATION_OWNER out of the way
   *     and then take the seat.
   *
   * Non-role edits (displayName/phone/addWorkspaceIds) are only blocked by
   * rule 3; rules 1 and 2 apply solely to a role change, so an admin
   * correcting their own display name is unaffected.
   */
  private assertRoleChangeAllowed(params: {
    actorUserId: string;
    actorRole: MembershipRole;
    targetUserId: string;
    targetCurrentRole: MembershipRole;
    requestedRole: MembershipRole | undefined;
  }): void {
    const { actorUserId, actorRole, targetUserId, targetCurrentRole, requestedRole } = params;
    const isSelf = actorUserId === targetUserId;

    // Rule 3 — applies to every edit, role or not.
    if (!isSelf && roleRank(targetCurrentRole) > roleRank(actorRole)) {
      throw new ForbiddenException(
        'You cannot modify a team member whose role is higher than your own.',
      );
    }

    if (!requestedRole) return;

    // Rule 1.
    if (isSelf) {
      throw new ForbiddenException(
        'You cannot change your own role. Ask another administrator to do it.',
      );
    }

    // Rule 2.
    if (roleRank(requestedRole) > roleRank(actorRole)) {
      throw new ForbiddenException(
        'You cannot assign a role higher than your own.',
      );
    }
  }

  private async requireMembership(
    organizationId: string,
    companyId: string,
    userId: string,
  ): Promise<CompanyMembership> {
    const membership = await this.prisma.companyMembership.findUnique({
      where: { organizationId_companyId_userId: { organizationId, companyId, userId } },
    });
    if (!membership) {
      throw new NotFoundException('Team member not found in this workspace.');
    }
    return membership;
  }

  private async loadWorkspacesByUserId(
    organizationId: string,
    userIds: string[],
  ): Promise<Map<string, TeamMemberWorkspace[]>> {
    const activeMemberships = await this.prisma.companyMembership.findMany({
      where: { organizationId, userId: { in: userIds }, status: 'ACTIVE' },
      include: { company: true },
    });

    const workspacesByUserId = new Map<string, TeamMemberWorkspace[]>();
    for (const membership of activeMemberships) {
      const workspaces = workspacesByUserId.get(membership.userId) ?? [];
      workspaces.push({ companyId: membership.companyId, companyName: membership.company.name });
      workspacesByUserId.set(membership.userId, workspaces);
    }
    return workspacesByUserId;
  }

  private async getMemberSummary(
    organizationId: string,
    companyId: string,
    userId: string,
  ): Promise<TeamMemberSummary> {
    const membership = await this.prisma.companyMembership.findUnique({
      where: { organizationId_companyId_userId: { organizationId, companyId, userId } },
      include: { user: true },
    });
    if (!membership) {
      throw new NotFoundException('Team member not found in this workspace.');
    }
    const workspacesByUserId = await this.loadWorkspacesByUserId(organizationId, [userId]);

    return {
      userId: membership.userId,
      email: membership.user.email,
      displayName: membership.user.displayName,
      phone: membership.user.phone,
      role: membership.role,
      status: membership.status,
      joinedAt: membership.createdAt.toISOString(),
      workspaces: workspacesByUserId.get(userId) ?? [],
    };
  }
}
