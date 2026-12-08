/**
 * pdf-parse ships no types, and its package entry point runs a debug block
 * when loaded as a main module — so the parser itself is imported directly
 * and declared here rather than pulling in an untyped `require`.
 */
declare module 'pdf-parse/lib/pdf-parse.js' {
  function pdfParse(data: Buffer): Promise<{ text: string }>;
  export = pdfParse;
}
