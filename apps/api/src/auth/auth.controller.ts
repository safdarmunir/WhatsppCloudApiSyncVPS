import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { loginSchema, signupSchema, type RequestActor } from '@cloudvision/shared';
import { CurrentActor } from '../common/current-actor.decorator';
import { SessionGuard, type RequestWithActor } from '../common/session.guard';
import { RateLimit, RateLimitGuard } from '../common/rate-limit.guard';
import { AuditService } from '../audit/audit.service';
import { loadEnv } from '../env';
import { PrismaService } from '../prisma/prisma.service';
import { OnboardingService } from '../onboarding/onboarding.service';
import { AuthService } from './auth.service';
import { clearSessionCookie, setSessionCookie } from './cookie.util';

/**
 * Sent only by the mobile app (see apps/mobile/src/api/client.ts) — never by
 * the web client's login/signup fetches. Its presence is the sole signal to
 * additionally return the raw session token in the JSON body below,
 * because a native app cannot read the httpOnly cookie into SecureStore the
 * way a browser cookie jar does. Web's response shape is unaffected either
 * way: it never sends this header, so it never gets the extra field.
 */
const MOBILE_CLIENT_HEADER = 'x-client-type';
const MOBILE_CLIENT_VALUE = 'mobile';

function isMobileClient(req: RequestWithActor): boolean {
  return req.headers[MOBILE_CLIENT_HEADER] === MOBILE_CLIENT_VALUE;
}

/**
 * RateLimitGuard here is the coarse volumetric layer of the brute-force
 * defence (P0-2): it caps how fast any single source can hit the
 * credential-checking routes at all. The precise, account-aware layer is
 * AuthThrottleService, which counts only *failed* attempts and is cleared by
 * a successful sign-in — see its class doc. The caps below are deliberately
 * well above normal human use (a person signing in mistypes a handful of
 * times, not 20) so legitimate users, including several behind one office
 * NAT address, are never blocked by this layer.
 *
 * Both layers key on `req.ip`, which is only trustworthy when TRUST_PROXY
 * is configured to match the actual deployment topology — see env.ts.
 */
@Controller('auth')
@UseGuards(RateLimitGuard)
export class AuthController {
  public constructor(
    private readonly authService: AuthService,
    private readonly auditService: AuditService,
    private readonly onboardingService: OnboardingService,
    private readonly prisma: PrismaService,
  ) {}

  @Post('login')
  @HttpCode(200)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'auth.login' })
  public async login(
    @Body() body: unknown,
    @Req() req: RequestWithActor,
    @Res({ passthrough: true }) res: Response,
  ) {
    const parsed = loginSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException('Invalid email or password.');
    }

    const result = await this.authService.login(parsed.data.email, parsed.data.password, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    setSessionCookie(res, result.token, result.expiresAt);

    if (isMobileClient(req)) {
      return { userId: result.userId, token: result.token, expiresAt: result.expiresAt.toISOString() };
    }
    return { userId: result.userId };
  }

  @Post('signup')
  @HttpCode(200)
  @RateLimit({ points: 10, durationSeconds: 60 * 10, keyPrefix: 'auth.signup' })
  public async signup(
    @Body() body: unknown,
    @Req() req: RequestWithActor,
    @Res({ passthrough: true }) res: Response,
  ) {
    const parsed = signupSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }

    const result = await this.authService.signup(parsed.data, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    setSessionCookie(res, result.token, result.expiresAt);

    if (isMobileClient(req)) {
      return { userId: result.userId, token: result.token, expiresAt: result.expiresAt.toISOString() };
    }
    return { userId: result.userId };
  }

  /**
   * Self-verify email — no email provider exists yet (see the Milestone 1
   * onboarding build report). Verifies only the *caller's own* account
   * (never accepts a target user id) and is unconditionally disabled in
   * production, where a 404 is indistinguishable from the route not
   * existing at all. The Super Admin "mark email verified" admin action is
   * the production-safe equivalent of this endpoint.
   */
  @Post('verify-email/dev')
  @HttpCode(200)
  @UseGuards(SessionGuard)
  public async verifyEmailDev(@CurrentActor() actor: RequestActor) {
    const env = loadEnv();
    if (env.NODE_ENV === 'production') {
      throw new NotFoundException();
    }

    const user = await this.prisma.user.update({
      where: { id: actor.identity.userId },
      data: { emailVerifiedAt: new Date() },
    });

    if (actor.tenant) {
      await this.onboardingService.recomputeStep(actor.tenant.organizationId, actor.tenant.companyId);
    }

    return { emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null };
  }

  /**
   * Slides the caller's own session expiry forward — see
   * AuthService.refreshSession. Deliberately does not touch the session
   * cookie: the browser's cookie already carries its own `expires` date set
   * at login (see cookie.util.ts), and this route never learns the raw
   * token value (only its hash is ever stored), so there is nothing safe to
   * re-set it to. Only the mobile app calls this today (see
   * apps/mobile/src/auth/auth-context.tsx's foreground refresh) — it
   * updates its own SecureStore-held `expiresAt` from the response.
   */
  @Post('refresh')
  @HttpCode(200)
  @UseGuards(SessionGuard)
  public async refresh(@CurrentActor() actor: RequestActor) {
    const { expiresAt } = await this.authService.refreshSession(actor.identity.sessionId);
    return { expiresAt: expiresAt.toISOString() };
  }

  @Post('logout')
  @HttpCode(200)
  @UseGuards(SessionGuard)
  public async logout(
    @CurrentActor() actor: RequestActor,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.authService.logout(actor.identity.sessionId);
    clearSessionCookie(res);
    return { ok: true };
  }

  @Get('me')
  @UseGuards(SessionGuard)
  public me(@CurrentActor() actor: RequestActor) {
    return {
      user: {
        id: actor.identity.userId,
        email: actor.identity.email,
        displayName: actor.identity.displayName,
        isPlatformAdministrator: actor.identity.isPlatformAdministrator,
        platformRole: actor.identity.platformRole,
      },
      tenant: actor.tenant,
    };
  }
}
