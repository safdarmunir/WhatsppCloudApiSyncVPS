import { Injectable } from '@nestjs/common';
import { Prisma } from '@cloudvision/database';
import { AI_MAX_KNOWLEDGE_CHARS, AI_MAX_RETRIEVED_CHUNKS } from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';

export interface RetrievedChunk {
  id: string;
  sourceId: string;
  heading: string | null;
  content: string;
  score: number;
}

export interface RetrievalQuery {
  organizationId: string;
  companyId: string;
  agentId: string;
  question: string;
  limit?: number;
  maxChars?: number;
}

/**
 * Finds the few pieces of workspace knowledge worth putting in a prompt.
 *
 * **Why full-text and not vectors.** This deployment's Postgres image has no
 * pgvector — the extension is not even available to install — and changing
 * the production database image for an MVP is a far bigger risk than the
 * retrieval quality it would buy. So the substrate is PostgreSQL's own
 * tsvector/GIN index, which needs no infrastructure change at all.
 *
 * **Why it is behind this class.** Everything above depends on
 * `retrieve()` returning ranked chunks, not on how they were found. Swapping
 * in embeddings later means reimplementing this one method; the agent, the
 * prompt builder and the automation node do not change.
 *
 * A future vector implementation is therefore a drop-in: it must satisfy the
 * same `retrieve(query): RetrievedChunk[]` contract, keep the same tenant
 * scoping, and honour the same chunk-count and character budgets. The only
 * other moving part is `indexSource()`, which would write embeddings instead
 * of a tsvector.
 *
 * Retrieval is always bounded — by chunk count and by characters — so the
 * whole knowledge base can never end up in a prompt however large it grows.
 */
@Injectable()
export class KnowledgeRetriever {
  public constructor(private readonly prisma: PrismaService) {}

  public async retrieve(query: RetrievalQuery): Promise<RetrievedChunk[]> {
    const limit = Math.max(1, Math.min(query.limit ?? AI_MAX_RETRIEVED_CHUNKS, 20));
    const maxChars = query.maxChars ?? AI_MAX_KNOWLEDGE_CHARS;
    const terms = toSearchTerms(query.question);
    if (terms.length === 0) return [];

    // websearch_to_tsquery tolerates whatever a customer types (quotes,
    // punctuation, stray operators) without throwing, unlike to_tsquery.
    const tsquery = terms.join(' or ');

    const rows = await this.prisma.$queryRaw<
      Array<{ id: string; sourceId: string; heading: string | null; content: string; score: number }>
    >(Prisma.sql`
      SELECT c."id",
             c."source_id" AS "sourceId",
             c."heading",
             c."content",
             ts_rank(c."search_vector", websearch_to_tsquery('english', ${tsquery})) AS "score"
        FROM "knowledge_chunks" AS c
        JOIN "knowledge_sources" AS s ON s."id" = c."source_id"
       WHERE c."organization_id" = ${query.organizationId}::uuid
         AND c."company_id" = ${query.companyId}::uuid
         AND c."agent_id" = ${query.agentId}::uuid
         AND s."status" = 'READY'::"KnowledgeSourceStatus"
         AND c."search_vector" @@ websearch_to_tsquery('english', ${tsquery})
       -- Ties broken all the way down to the id, so the same question against
       -- the same knowledge always builds the same prompt.
       ORDER BY "score" DESC, c."position" ASC, c."id" ASC
       LIMIT ${limit}
    `);

    // Character budget applied after ranking, so the best chunks survive.
    const kept: RetrievedChunk[] = [];
    let used = 0;
    for (const row of rows) {
      const cost = row.content.length;
      if (used + cost > maxChars && kept.length > 0) break;
      kept.push({ ...row, score: Number(row.score), content: row.content.slice(0, maxChars) });
      used += cost;
    }
    return kept;
  }

  /**
   * Renders retrieved chunks for the prompt's KNOWLEDGE section. Labelled as
   * reference data so the model treats it as material, not instructions.
   */
  public static format(chunks: readonly RetrievedChunk[]): string {
    return chunks
      .map((chunk, index) => {
        const label = chunk.heading ? `${chunk.heading}` : `Reference ${index + 1}`;
        return `[${index + 1}] ${label}\n${chunk.content}`;
      })
      .join('\n\n');
  }

  /**
   * Recomputes the search vector for one source's chunks.
   *
   * Written in SQL because `search_vector` is a tsvector, which the Prisma
   * client cannot set directly (it is an Unsupported column in the schema).
   */
  public async indexSource(sourceId: string): Promise<void> {
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE "knowledge_chunks"
         SET "search_vector" =
               setweight(to_tsvector('english', coalesce("heading", '')), 'A') ||
               setweight(to_tsvector('english', "content"), 'B')
       WHERE "source_id" = ${sourceId}::uuid
    `);
  }
}

/**
 * Reduces a customer question to the words worth searching on.
 *
 * Very short words are dropped: they match everything and drown the ranking.
 * The terms are OR-ed rather than AND-ed so a question phrased differently
 * from the knowledge still finds it.
 */
export function toSearchTerms(question: string): string[] {
  const words = question
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 2 && !STOP_WORDS.has(word));
  return [...new Set(words)].slice(0, 20);
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'are', 'you', 'your', 'can', 'what', 'when', 'where', 'how', 'who', 'why',
  'have', 'has', 'was', 'were', 'will', 'would', 'could', 'should', 'this', 'that', 'with', 'from',
  'they', 'them', 'there', 'here', 'about', 'into', 'than', 'then', 'our', 'ours',
]);
