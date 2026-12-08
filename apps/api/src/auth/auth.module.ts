import { Module } from '@nestjs/common';
import { SessionGuard } from '../common/session.guard';
import { RedisService } from '../common/redis.service';
import { OnboardingModule } from '../onboarding/onboarding.module';
import { EmailModule } from '../email/email.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { AuthThrottleService } from './auth-throttle.service';

@Module({
  imports: [OnboardingModule, EmailModule],
  controllers: [AuthController],
  // AuthThrottleService holds the brute-force counters in module-scoped
  // (singleton) state, so it must be provided exactly once here rather than
  // instantiated per-consumer.
  providers: [AuthService, AuthThrottleService, RedisService, SessionGuard],
  exports: [AuthService, AuthThrottleService, RedisService, SessionGuard],
})
export class AuthModule {}
