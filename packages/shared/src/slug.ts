/** Lowercase, hyphenated, ASCII-safe slug — falls back to "workspace" for input that has no slug-safe characters at all. */
export function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'workspace'
  );
}
