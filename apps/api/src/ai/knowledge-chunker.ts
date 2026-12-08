import {
  KNOWLEDGE_CHUNK_OVERLAP_CHARS,
  KNOWLEDGE_CHUNK_TARGET_CHARS,
  type KnowledgeSourceType,
} from '@cloudvision/shared';

export interface KnowledgeChunkDraft {
  position: number;
  content: string;
  heading: string | null;
}

export interface FaqItem {
  question: string;
  answer: string;
}

/**
 * Deterministic chunking: the same input always produces the same chunks, so
 * re-processing a source (or a test) is reproducible.
 *
 * Splitting is paragraph-first, then sentence, and only then a hard cut, so a
 * chunk usually ends where a thought does. Consecutive chunks overlap
 * slightly, which stops an answer being lost exactly on a boundary.
 */
export function chunkText(text: string, headingPrefix: string | null = null): KnowledgeChunkDraft[] {
  const normalized = normalizeWhitespace(text);
  if (normalized.length === 0) return [];

  const paragraphs = normalized.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  const pieces: string[] = [];
  let current = '';

  for (const paragraph of paragraphs) {
    if (paragraph.length > KNOWLEDGE_CHUNK_TARGET_CHARS) {
      if (current) {
        pieces.push(current);
        current = '';
      }
      pieces.push(...splitLongBlock(paragraph));
      continue;
    }
    const candidate = current ? `${current}\n\n${paragraph}` : paragraph;
    if (candidate.length > KNOWLEDGE_CHUNK_TARGET_CHARS) {
      if (current) pieces.push(current);
      current = paragraph;
    } else {
      current = candidate;
    }
  }
  if (current) pieces.push(current);

  return withOverlap(pieces).map((content, index) => ({
    position: index,
    content,
    heading: headingPrefix,
  }));
}

/**
 * One chunk per question/answer pair. FAQs are already the right size, and
 * keeping a pair whole is what makes a retrieved answer usable verbatim.
 */
export function chunkFaq(items: readonly FaqItem[]): KnowledgeChunkDraft[] {
  return items
    .map((item) => ({
      question: normalizeWhitespace(item.question),
      answer: normalizeWhitespace(item.answer),
    }))
    .filter((item) => item.question.length > 0 && item.answer.length > 0)
    .map((item, index) => ({
      position: index,
      // Both sides are stored: the question carries the words a customer is
      // likely to use, which is what full-text retrieval matches on.
      content: `Q: ${item.question}\nA: ${item.answer}`,
      heading: item.question.slice(0, 200),
    }));
}

export function chunkForType(
  type: KnowledgeSourceType,
  input: { text?: string; items?: readonly FaqItem[]; title: string },
): KnowledgeChunkDraft[] {
  if (type === 'FAQ') return chunkFaq(input.items ?? []);
  return chunkText(input.text ?? '', input.title.slice(0, 200));
}

function normalizeWhitespace(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    // Collapse the runs of spaces PDF extraction tends to leave behind,
    // without destroying paragraph breaks.
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Splits a single oversized paragraph on sentence boundaries, then hard-cuts. */
function splitLongBlock(paragraph: string): string[] {
  const sentences = paragraph.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) ?? [paragraph];
  const out: string[] = [];
  let current = '';
  for (const sentence of sentences) {
    const piece = sentence.trim();
    if (!piece) continue;
    if (piece.length > KNOWLEDGE_CHUNK_TARGET_CHARS) {
      if (current) {
        out.push(current);
        current = '';
      }
      for (let index = 0; index < piece.length; index += KNOWLEDGE_CHUNK_TARGET_CHARS) {
        out.push(piece.slice(index, index + KNOWLEDGE_CHUNK_TARGET_CHARS));
      }
      continue;
    }
    const candidate = current ? `${current} ${piece}` : piece;
    if (candidate.length > KNOWLEDGE_CHUNK_TARGET_CHARS) {
      out.push(current);
      current = piece;
    } else {
      current = candidate;
    }
  }
  if (current) out.push(current);
  return out;
}

/** Carries the tail of each chunk into the next, so answers survive a boundary. */
function withOverlap(pieces: readonly string[]): string[] {
  if (pieces.length <= 1) return [...pieces];
  return pieces.map((piece, index) => {
    if (index === 0) return piece;
    const previous = pieces[index - 1]!;
    const overlap = previous.slice(-KNOWLEDGE_CHUNK_OVERLAP_CHARS).trim();
    return overlap ? `…${overlap}\n\n${piece}` : piece;
  });
}
