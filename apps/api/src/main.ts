import 'reflect-metadata';
import path from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import { AppModule } from './app.module';
import { loadEnv } from './env';
import { securityHeaders } from './common/security-headers.middleware';
import { JsonLogger } from './common/logging/json-logger';
import { createRequestLoggingMiddleware } from './common/logging/request-logging.middleware';
import { configureMetaWebhookIngress } from './webhooks/meta-webhook-ingress';
import { configureContactImportBodyLimit } from './contacts/contact-import-ingress';

// Docker Compose injects real environment variables directly and never
// ships a .env file into the image, so this is a no-op there. For host-run
// dev (`npm run dev:api`) it loads the repo-root .env before validation.
loadDotenv({ path: path.resolve(__dirname, '../../../.env') });

async function bootstrap(): Promise<void> {
  // Fail fast with a complete list of missing/invalid config before
  // anything else starts.
  const env = loadEnv();

  // Structured logger installed before the app so Nest's own bootstrap
  // messages are emitted in the same format as everything else.
  const logger = new JsonLogger({
    service: 'api',
    level: env.LOG_LEVEL,
    json: env.LOG_FORMAT === 'json',
  });

  const app = await NestFactory.create(AppModule, {
    logger,
    // Preserves req.rawBody (the exact, unmodified bytes) alongside normal
    // JSON body parsing — required to verify Meta's X-Hub-Signature-256
    // webhook signature, which is computed over the raw body.
    rawBody: true,
  });

  // Never advertise the framework — free reconnaissance for an attacker and
  // of no value to any client.
  app.getHttpAdapter().getInstance().disable('x-powered-by');

  // Whether `req.ip` is derived from X-Forwarded-For. This directly governs
  // the correctness of the per-IP brute-force protection (see
  // AuthThrottleService): behind a reverse proxy without this, every request
  // looks like it came from the proxy and all users share one bucket;
  // exposed directly *with* it, a client could spoof the header and give
  // itself a fresh bucket per request. Neither default is safe for both
  // topologies, so it is explicit configuration rather than a guess.
  if (env.TRUST_PROXY) {
    // A single trusted hop — the reverse proxy immediately in front of us.
    app.getHttpAdapter().getInstance().set('trust proxy', 1);
  }

  // Before Nest's own 100 kb JSON parser, so a full 5,000-row contact
  // import is not rejected at the transport layer. Scoped to that route.
  configureContactImportBodyLimit(app);

  app.use(cookieParser());
  // Correlation id first, so every later middleware/guard/handler log line
  // carries it.
  app.use(createRequestLoggingMiddleware(logger));
  app.use(securityHeaders);
  app.enableCors({
    origin: env.WEB_ORIGIN,
    credentials: true,
  });
  // Before listen() initialises the app, so it runs ahead of Nest's global
  // JSON parser: the Meta webhook body is size-capped and HMAC-verified as
  // raw bytes before anything parses it. After the request logger, so its
  // rejections are still (sparingly) access-logged.
  configureMetaWebhookIngress(app);

  await app.listen(env.API_PORT, '0.0.0.0');
  logger.event('log', 'api.started', { port: env.API_PORT, nodeEnv: env.NODE_ENV });
}

bootstrap().catch((error: unknown) => {
  console.error('Failed to start API:', error);
  process.exit(1);
});
