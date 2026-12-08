import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { InboxModule } from '../inbox/inbox.module';
import { TemplatesModule } from '../templates/templates.module';
import { ApiKeyGuard } from './api-key.guard';
import { ApiKeysController } from './api-keys.controller';
import { ApiKeysService } from './api-keys.service';
import { ApiUsageService, DEFAULT_PUBLIC_API_LIMITS, PUBLIC_API_LIMITS } from './api-usage.service';
import { IdempotencyService } from './idempotency.service';
import { PublicApiV1Controller } from './public-api-v1.controller';
import { PublicApiService } from './public-api.service';

/**
 * The tenant-facing public API (/v1) and the session-authenticated management
 * of the API keys that call it. Sending goes through InboxService and
 * TemplatesService, so the public API has no messaging logic of its own.
 */
@Module({
  imports: [AuthModule, InboxModule, TemplatesModule],
  controllers: [ApiKeysController, PublicApiV1Controller],
  providers: [
    ApiKeyGuard,
    ApiKeysService,
    ApiUsageService,
    IdempotencyService,
    PublicApiService,
    { provide: PUBLIC_API_LIMITS, useValue: DEFAULT_PUBLIC_API_LIMITS },
  ],
})
export class PublicApiModule {}
