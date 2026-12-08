import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { KnowledgeSource } from '@cloudvision/database';
import {
  KNOWLEDGE_PDF_MAX_BYTES,
  KNOWLEDGE_TEXT_MAX_CHARS,
  type CreateFaqKnowledgeInput,
  type CreateTextKnowledgeInput,
  type KnowledgeSourceView,
} from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AiAgentService, type TenantScope } from './ai-agent.service';
import { chunkFaq, chunkText, type KnowledgeChunkDraft } from './knowledge-chunker';
import { KnowledgeRetriever } from './knowledge-retriever';

/** WhatsApp-style allow-list: only a real PDF is accepted. */
const PDF_MIME_TYPES = new Set(['application/pdf']);
const PDF_MAGIC = '%PDF-';

/**
 * Ingests workspace knowledge and keeps its chunks in step.
 *
 * Nothing executable is ever stored: a PDF is reduced to text at upload time
 * and the file itself is discarded, so the knowledge base holds only strings
 * that will later be quoted into a prompt as reference data.
 */
@Injectable()
export class KnowledgeService {
  private readonly logger = new Logger(KnowledgeService.name);

  public constructor(
    private readonly prisma: PrismaService,
    private readonly agents: AiAgentService,
    private readonly retriever: KnowledgeRetriever,
  ) {}

  public async list(scope: TenantScope): Promise<KnowledgeSourceView[]> {
    const agent = await this.agents.findAgent(scope);
    if (!agent) return [];
    const sources = await this.prisma.knowledgeSource.findMany({
      where: { ...scope, agentId: agent.id },
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { chunks: true } } },
    });
    return sources.map((source) => this.toView(source, source._count.chunks));
  }

  public async addText(scope: TenantScope, userId: string, input: CreateTextKnowledgeInput): Promise<KnowledgeSourceView> {
    const content = String(input.content).slice(0, KNOWLEDGE_TEXT_MAX_CHARS);
    return this.ingest(scope, userId, {
      type: 'TEXT',
      title: String(input.title),
      content,
      chunks: chunkText(content, String(input.title).slice(0, 200)),
    });
  }

  public async addFaq(scope: TenantScope, userId: string, input: CreateFaqKnowledgeInput): Promise<KnowledgeSourceView> {
    const items = (input.items ?? []) as Array<{ question: string; answer: string }>;
    const chunks = chunkFaq(items);
    if (chunks.length === 0) throw new BadRequestException('Add at least one question and answer.');
    return this.ingest(scope, userId, {
      type: 'FAQ',
      title: String(input.title),
      content: items.map((item) => `Q: ${item.question}\nA: ${item.answer}`).join('\n\n'),
      chunks,
    });
  }

  /**
   * Accepts a PDF, extracts its text and discards the file.
   *
   * A PDF that cannot be read is recorded as FAILED rather than throwing the
   * whole upload away, so the workspace can see why — and a failed source is
   * never retrieved, so the agent keeps working.
   */
  public async addPdf(
    scope: TenantScope,
    userId: string,
    file: { buffer: Buffer; mimetype: string; originalname: string; size: number },
    title?: string,
  ): Promise<KnowledgeSourceView> {
    if (!PDF_MIME_TYPES.has(file.mimetype)) {
      throw new BadRequestException('Only PDF files can be uploaded as knowledge.');
    }
    if (file.size > KNOWLEDGE_PDF_MAX_BYTES) {
      throw new BadRequestException(`A knowledge PDF may be at most ${KNOWLEDGE_PDF_MAX_BYTES / (1024 * 1024)} MB.`);
    }
    // Content sniffing, not just the declared type: the header is what makes
    // this actually a PDF rather than something renamed.
    if (file.buffer.subarray(0, 5).toString('latin1') !== PDF_MAGIC) {
      throw new BadRequestException('That file is not a valid PDF.');
    }

    const agent = await this.requireAgent(scope);
    const source = await this.prisma.knowledgeSource.create({
      data: {
        ...scope,
        agentId: agent.id,
        type: 'PDF',
        title: (title?.trim() || file.originalname || 'Uploaded PDF').slice(0, 200),
        status: 'PROCESSING',
        originalFilename: file.originalname?.slice(0, 255) ?? null,
        byteSize: file.size,
        createdByUserId: userId,
      },
    });

    let text: string;
    try {
      text = await extractPdfText(file.buffer);
    } catch (error) {
      this.logger.warn(
        `PDF extraction failed for source ${source.id}: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      const failed = await this.prisma.knowledgeSource.update({
        where: { id: source.id },
        data: { status: 'FAILED', errorMessage: 'The text of this PDF could not be read.' },
      });
      return this.toView(failed, 0);
    }

    if (text.trim().length === 0) {
      const failed = await this.prisma.knowledgeSource.update({
        where: { id: source.id },
        data: { status: 'FAILED', errorMessage: 'This PDF contains no extractable text (it may be a scan).' },
      });
      return this.toView(failed, 0);
    }

    const content = text.slice(0, KNOWLEDGE_TEXT_MAX_CHARS);
    const chunks = chunkText(content, source.title);
    await this.writeChunks(scope, agent.id, source.id, chunks);
    const ready = await this.prisma.knowledgeSource.update({
      where: { id: source.id },
      data: { status: 'READY', content },
    });
    return this.toView(ready, chunks.length);
  }

  /** Removing a source removes its chunks — the cascade is enforced by the schema. */
  public async remove(scope: TenantScope, sourceId: string): Promise<{ deleted: true }> {
    await this.agents.assertEntitled(scope);
    const source = await this.prisma.knowledgeSource.findFirst({ where: { ...scope, id: sourceId } });
    if (!source) throw new NotFoundException('Knowledge source not found.');
    await this.prisma.knowledgeSource.delete({ where: { id: source.id } });
    return { deleted: true };
  }

  public async preview(scope: TenantScope, sourceId: string) {
    const source = await this.prisma.knowledgeSource.findFirst({
      where: { ...scope, id: sourceId },
      include: { _count: { select: { chunks: true } }, chunks: { orderBy: { position: 'asc' }, take: 5 } },
    });
    if (!source) throw new NotFoundException('Knowledge source not found.');
    return {
      source: this.toView(source, source._count.chunks),
      chunks: source.chunks.map((chunk) => ({
        id: chunk.id,
        position: chunk.position,
        heading: chunk.heading,
        content: chunk.content.slice(0, 2000),
      })),
    };
  }

  private async ingest(
    scope: TenantScope,
    userId: string,
    input: { type: 'TEXT' | 'FAQ'; title: string; content: string; chunks: KnowledgeChunkDraft[] },
  ): Promise<KnowledgeSourceView> {
    const agent = await this.requireAgent(scope);
    const source = await this.prisma.knowledgeSource.create({
      data: {
        ...scope,
        agentId: agent.id,
        type: input.type,
        title: input.title.slice(0, 200),
        status: 'PROCESSING',
        content: input.content,
        createdByUserId: userId,
      },
    });
    await this.writeChunks(scope, agent.id, source.id, input.chunks);
    const ready = await this.prisma.knowledgeSource.update({ where: { id: source.id }, data: { status: 'READY' } });
    return this.toView(ready, input.chunks.length);
  }

  private async writeChunks(
    scope: TenantScope,
    agentId: string,
    sourceId: string,
    chunks: readonly KnowledgeChunkDraft[],
  ): Promise<void> {
    if (chunks.length === 0) return;
    await this.prisma.knowledgeChunk.createMany({
      data: chunks.map((chunk) => ({
        ...scope,
        agentId,
        sourceId,
        position: chunk.position,
        content: chunk.content,
        heading: chunk.heading,
      })),
    });
    // The tsvector is written separately: it is an Unsupported column, so the
    // Prisma client cannot set it directly (see KnowledgeRetriever).
    await this.retriever.indexSource(sourceId);
  }

  private async requireAgent(scope: TenantScope) {
    await this.agents.assertEntitled(scope);
    const agent = await this.agents.findAgent(scope);
    if (!agent) throw new BadRequestException('Create the AI agent before adding knowledge.');
    return agent;
  }

  private toView(source: KnowledgeSource, chunkCount: number): KnowledgeSourceView {
    return {
      id: source.id,
      type: source.type,
      title: source.title,
      status: source.status,
      originalFilename: source.originalFilename,
      chunkCount,
      preview: source.content ? source.content.slice(0, 500) : null,
      errorMessage: source.errorMessage,
      createdAt: source.createdAt.toISOString(),
      updatedAt: source.updatedAt.toISOString(),
    };
  }
}

/**
 * Extracts text from a PDF buffer.
 *
 * The library's package entry point runs a debug block when it is loaded as
 * a main module, so the parser itself is required directly. Loaded lazily so
 * an API that never touches knowledge never pays for it.
 */
export async function extractPdfText(buffer: Buffer): Promise<string> {
  const pdfParse = (await import('pdf-parse/lib/pdf-parse.js')).default;
  const parsed = await pdfParse(buffer);
  return parsed.text ?? '';
}
