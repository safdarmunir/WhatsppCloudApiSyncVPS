import { randomBytes } from 'node:crypto';
import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@cloudvision/database';
import {
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  slugify,
  verifyPassword,
  type SignupInput,
} from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { loadEnv } from '../env';
import { isPlatformAdministrator, resolveTenantContext } from '../common/tenant-resolution';
import { EMAIL_PROVIDER, type EmailProvider } from '../email/email-provider';
import { AuthThrottleService } from './auth-throttle.service';

export interface LoginResult {
  token: string;
  expiresAt: Date;
  userId: string;
  sessionId: string;
}

export interface LoginMeta {
  ipAddress?: string;
  userAgent?: string;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  public constructor(
    private readonly prisma: PrismaService,
    @Inject(EMAIL_PROVIDER) private readonly emailProvider: EmailProvider,
    private readonly authThrottle: AuthThrottleService,
  ) {}

  public async login(email: string, password: string, meta: LoginMeta): Promise<LoginResult> {
    const normalizedEmail = email.trim().toLowerCase();

    // Brute-force gate (P0-2). Checked before the user lookup and before
    // verifyPassword so a locked-out caller never reaches the deliberately
    // expensive scrypt comparison — that is what stops repeated guessing
    // from doubling as a CPU-exhaustion attack. Throws 429; never returns a
    // session, so this can only ever deny access, never grant it.
    await this.authThrottle.assertNotLockedOut(normalizedEmail, meta.ipAddress);

    const user = await this.prisma.user.findUnique({ where: { email: normalizedEmail } });

    // Deliberately identical error for "no such user" and "wrong password" —
    // never let a caller distinguish account existence from login failure.
    // Failures are recorded for unknown emails too, for the same reason: if
    // only real accounts could be locked out, the lockout itself would leak
    // which addresses exist.
    const invalidCredentials = () => new UnauthorizedException('Invalid email or password.');

    if (!user) {
      await this.authThrottle.recordFailure(normalizedEmail, meta.ipAddress);
      throw invalidCredentials();
    }

    const passwordValid = await verifyPassword(password, user.passwordHash);
    if (!passwordValid) {
      await this.authThrottle.recordFailure(normalizedEmail, meta.ipAddress);
      throw invalidCredentials();
    }

    // Genuine sign-in — clear both counters so an honest user who mistyped
    // a couple of times carries no residual lockout.
    await this.authThrottle.recordSuccess(normalizedEmail, meta.ipAddress);

    const env = loadEnv();
    const token = generateSessionToken();
    const tokenHash = hashSessionToken(token);
    const expiresAt = new Date(Date.now() + env.SESSION_TTL_HOURS * 60 * 60 * 1000);

    const preference = await this.prisma.workspacePreference.findUnique({
      where: { userId: user.id },
    });

    let activeOrganizationId: string | null = null;
    let activeCompanyId: string | null = null;

    if (preference) {
      // Re-validate the stored preference against live membership — it was
      // only ever written through the validated workspace-select endpoint,
      // but membership may have been revoked since.
      const platformAdmin = await isPlatformAdministrator(this.prisma, user.id);
      const tenant = await resolveTenantContext(
        this.prisma,
        user.id,
        preference.organizationId,
        preference.companyId,
        platformAdmin,
      );
      if (tenant) {
        activeOrganizationId = tenant.organizationId;
        activeCompanyId = tenant.companyId;
      }
    }

    const session = await this.prisma.session.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt,
        userAgent: meta.userAgent?.slice(0, 300),
        ipAddress: meta.ipAddress,
        activeOrganizationId,
        activeCompanyId,
      },
    });

    return { token, expiresAt, userId: user.id, sessionId: session.id };
  }

  public async logout(sessionId: string): Promise<void> {
    await this.prisma.session.update({
      where: { id: sessionId },
      data: { revokedAt: new Date() },
    });
  }

  /**
   * Slides the given session's expiry forward by another full
   * SESSION_TTL_HOURS window — never rotates the token itself, so there's
   * no race where a client could lose its only valid credential mid-refresh
   * (e.g. the response never arrives after the server already issued a new
   * token). Primarily for the mobile app, which has no browser cookie jar
   * to fall back on and would otherwise need to force a full re-login every
   * SESSION_TTL_HOURS even for a daily-active user. SessionGuard already
   * guarantees this only runs for a session that is not expired/revoked.
   */
  public async refreshSession(sessionId: string): Promise<{ expiresAt: Date }> {
    const env = loadEnv();
    const expiresAt = new Date(Date.now() + env.SESSION_TTL_HOURS * 60 * 60 * 1000);
    await this.prisma.session.update({
      where: { id: sessionId },
      data: { expiresAt },
    });
    return { expiresAt };
  }

  /**
   * Public signup: creates User + Organization + Company + Owner
   * membership (+ WorkspacePreference + OnboardingProgress + audit event)
   * in one transaction. If any step fails, the whole transaction rolls
   * back — there is no code path that leaves a User row behind without its
   * workspace, or a workspace without its owner membership. Session
   * creation happens after the transaction commits (mirrors login) since
   * it is not part of the "no partial account" guarantee: a session
   * failure here still leaves a fully valid, immediately-loginable account.
   */
  public async signup(input: SignupInput, meta: LoginMeta): Promise<LoginResult> {
    const email = input.email.trim().toLowerCase();

    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) {
      throw new ConflictException('An account with this email already exists.');
    }

    const passwordHash = await hashPassword(input.password);
    // Organization slugs are globally unique and business names collide in
    // a public signup flow — a random suffix avoids a retry loop. The
    // brand-new Company's slug needs no suffix: it is unique per
    // organization, and this organization has no other companies yet.
    // Simplified signup asks for four fields only, so a business name is
    // optional now — fall back to the person's own name so the workspace is
    // still recognisable, and let them rename it later in Settings.
    const workspaceName = input.businessName?.trim() || `${input.fullName}'s workspace`;
    const organizationSlug = `${slugify(workspaceName)}-${randomBytes(3).toString('hex')}`;
    const companySlug = slugify(workspaceName);

    const created = await this.prisma.$transaction(async (tx) => {
      let user;
      try {
        user = await tx.user.create({
          data: { email, passwordHash, displayName: input.fullName },
        });
      } catch (error) {
        // Backstop for a genuine race between the check above and this
        // insert — the unique constraint on User.email is the real source
        // of truth; this just turns a raw P2002 into the same clean error.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw new ConflictException('An account with this email already exists.');
        }
        throw error;
      }

      const organization = await tx.organization.create({
        data: { name: workspaceName, slug: organizationSlug, createdById: user.id },
      });

      const orgMembership = await tx.organizationMembership.create({
        data: {
          organizationId: organization.id,
          userId: user.id,
          role: 'ORGANIZATION_OWNER',
          status: 'ACTIVE',
          createdById: user.id,
        },
      });

      const company = await tx.company.create({
        data: {
          organizationId: organization.id,
          name: workspaceName,
          slug: companySlug,
          businessPhone: input.mobileNumber,
          country: input.country ?? null,
          createdById: user.id,
        },
      });

      await tx.companyMembership.create({
        data: {
          organizationId: organization.id,
          companyId: company.id,
          organizationMembershipId: orgMembership.id,
          userId: user.id,
          role: 'ORGANIZATION_OWNER',
          status: 'ACTIVE',
          createdById: user.id,
        },
      });

      await tx.workspacePreference.create({
        data: { userId: user.id, organizationId: organization.id, companyId: company.id },
      });

      // ACCOUNT_CREATED and COMPANY_CREATED are both satisfied by this same
      // transaction — EMAIL_VERIFICATION is the first real resting step.
      await tx.onboardingProgress.create({
        data: {
          organizationId: organization.id,
          companyId: company.id,
          currentStep: 'EMAIL_VERIFICATION',
        },
      });

      await tx.auditEvent.create({
        data: {
          organizationId: organization.id,
          companyId: company.id,
          actorUserId: user.id,
          action: 'auth.signup',
          entityType: 'user',
          entityId: user.id,
          metadata: { email },
        },
      });

      return { userId: user.id, organizationId: organization.id, companyId: company.id };
    });

    // Best-effort only — a signup is fully complete and immediately
    // loginable the moment the transaction above commits. Whether this
    // provider actually delivers anything (see EMAIL_VERIFICATION_MODE) is
    // never allowed to fail the request.
    try {
      await this.emailProvider.sendVerificationEmail({ to: email, displayName: input.fullName });
    } catch (error) {
      this.logger.warn(`sendVerificationEmail failed for ${email}: ${(error as Error).message}`);
    }

    const env = loadEnv();
    const token = generateSessionToken();
    const tokenHash = hashSessionToken(token);
    const expiresAt = new Date(Date.now() + env.SESSION_TTL_HOURS * 60 * 60 * 1000);

    const session = await this.prisma.session.create({
      data: {
        userId: created.userId,
        tokenHash,
        expiresAt,
        userAgent: meta.userAgent?.slice(0, 300),
        ipAddress: meta.ipAddress,
        activeOrganizationId: created.organizationId,
        activeCompanyId: created.companyId,
      },
    });

    return { token, expiresAt, userId: created.userId, sessionId: session.id };
  }
}
