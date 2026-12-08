import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { loadEnv } from '../env';
import { META_GRAPH_CLIENT, HttpMetaGraphClient } from './meta-graph-client';
import { LocalMockAwareMetaGraphClient } from './meta-graph-client.local-mock';
import { WhatsAppConnectionService } from './whatsapp-connection.service';
import { WhatsAppController } from './whatsapp.controller';

@Module({
  imports: [AuthModule],
  controllers: [WhatsAppController],
  providers: [
    WhatsAppConnectionService,
    {
      provide: META_GRAPH_CLIENT,
      useFactory: () => {
        const env = loadEnv();
        const client = new HttpMetaGraphClient({
          graphApiVersion: env.META_GRAPH_API_VERSION,
          appId: env.META_APP_ID ?? '',
          appSecret: env.META_APP_SECRET ?? '',
        });
        // Local dev/testing only — env.ts rejects META_GRAPH_MOCK=true
        // whenever NODE_ENV=production, so this branch is unreachable there.
        // See meta-graph-client.local-mock.ts for exactly what it intercepts.
        return env.META_GRAPH_MOCK ? new LocalMockAwareMetaGraphClient(client) : client;
      },
    },
  ],
  exports: [WhatsAppConnectionService, META_GRAPH_CLIENT],
})
export class WhatsAppModule {}
