import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { InboxModule } from '../inbox/inbox.module';
import { AiAgentController } from './ai-agent.controller';
import { AiAgentService } from './ai-agent.service';
import { AiHandoverService } from './ai-handover.service';
import { AiInternalController } from './ai-internal.controller';
import { AiProviderFactory } from './ai-provider.factory';
import { AiProviderKeyCipher } from './ai-provider-key.cipher';
import { AiQueueService } from './ai-queue.service';
import { AiResponseService } from './ai-response.service';
import { AiTriggerService } from './ai-trigger.service';
import { KnowledgeRetriever } from './knowledge-retriever';
import { KnowledgeService } from './knowledge.service';

/**
 * AI Agent: provider adapters, knowledge base, retrieval, generation and
 * human handover.
 *
 * Replies are sent through InboxModule rather than a second send path, so an
 * AI message inherits the WhatsApp connection, the 24-hour window, contact
 * quota and the monthly outbound allowance unchanged.
 *
 * WebhooksModule and AutomationsModule import this module (for
 * AiTriggerService and AiResponseService); this module imports neither, so
 * the graph stays acyclic.
 */
@Module({
  imports: [AuthModule, InboxModule],
  controllers: [AiAgentController, AiInternalController],
  providers: [
    AiProviderKeyCipher,
    AiProviderFactory,
    KnowledgeRetriever,
    KnowledgeService,
    AiAgentService,
    AiHandoverService,
    AiQueueService,
    AiResponseService,
    AiTriggerService,
  ],
  exports: [
    AiResponseService,
    AiTriggerService,
    AiQueueService,
    AiAgentService,
    AiHandoverService,
    AiProviderFactory,
    KnowledgeRetriever,
  ],
})
export class AiModule {}
