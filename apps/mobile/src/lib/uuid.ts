/**
 * RFC 4122 v4 UUID generator using Math.random — good enough for a
 * client-request idempotency key (clientRequestId), which only needs to be
 * unique-looking and pass zod's `.uuid()` format check, never
 * cryptographically unguessable. Avoids depending on the Web Crypto API,
 * which Hermes doesn't provide without an extra native polyfill package.
 */
export function uuidv4(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const random = (Math.random() * 16) | 0;
    const value = char === 'x' ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}
