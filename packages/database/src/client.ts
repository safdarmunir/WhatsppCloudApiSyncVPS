import { PrismaClient } from '@prisma/client';

export function createPrismaClient(datasourceUrl?: string): PrismaClient {
  return new PrismaClient(
    datasourceUrl ? { datasources: { db: { url: datasourceUrl } } } : undefined,
  );
}

let defaultClient: PrismaClient | undefined;

/** Process-wide singleton for long-lived services (API, worker). */
export function getPrismaClient(): PrismaClient {
  if (!defaultClient) {
    defaultClient = createPrismaClient();
  }
  return defaultClient;
}

export * from '@prisma/client';
