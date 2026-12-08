# syntax=docker/dockerfile:1
# ---------------------------------------------------------------------------
# CloudVision API — multi-stage production image.
#
# Stage 1 builds with the full toolchain; stage 2 is a fresh runtime that
# receives only compiled output and pruned production dependencies. The
# previous single-stage image shipped TypeScript, ESLint, vitest, the Prisma
# CLI, every test file and the whole source tree into production.
# ---------------------------------------------------------------------------

# ----------------------------- builder -------------------------------------
FROM node:22-alpine AS builder
WORKDIR /app

# Prisma's engines need a real OpenSSL to pick the right libssl on musl.
RUN apk add --no-cache openssl

# Copy manifests first so `npm ci` is cached independently of source changes.
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/ui/package.json packages/ui/package.json

# Install ONLY the workspaces this image needs. A bare `npm ci` resolves
# the entire lockfile, which drags apps/web (next, ~290 MB) and
# apps/mobile (expo/react-native/hermes, ~200 MB) into a backend image
# that can never execute either of them.
RUN npm ci --include-workspace-root \n      --workspace @cloudvision/api \n      --workspace @cloudvision/database \n      --workspace @cloudvision/shared

COPY . .

RUN npm run build --workspace @cloudvision/shared \
 && npm run prisma:generate --workspace @cloudvision/database \
 && npm run build --workspace @cloudvision/database \
 && npm run build --workspace @cloudvision/api

# Drop devDependencies from the tree that will be copied forward. Done here
# rather than reinstalling in the runner so the generated Prisma client (which
# lives inside node_modules) survives.
RUN npm prune --omit=dev --include-workspace-root \n      --workspace @cloudvision/api \n      --workspace @cloudvision/database \n      --workspace @cloudvision/shared

# ----------------------------- runtime -------------------------------------
FROM node:22-alpine AS runtime
WORKDIR /app

RUN apk add --no-cache openssl

# Created before the copies so each COPY --chown lands with correct ownership.
# A trailing `chown -R` would instead rewrite every file and store the whole
# tree a second time as a new layer.
RUN addgroup -S cloudvision && adduser -S cloudvision -G cloudvision

ENV NODE_ENV=production

# Only what the process actually needs at runtime: pruned dependencies,
# compiled JS, and the Prisma schema/migrations. No source, no tests, no
# toolchain, and — because .dockerignore excludes them — no .env files.
COPY --from=builder --chown=cloudvision:cloudvision /app/node_modules ./node_modules
COPY --from=builder --chown=cloudvision:cloudvision /app/package.json ./package.json
COPY --from=builder --chown=cloudvision:cloudvision /app/apps/api/dist ./apps/api/dist
COPY --from=builder --chown=cloudvision:cloudvision /app/apps/api/package.json ./apps/api/package.json
COPY --from=builder --chown=cloudvision:cloudvision /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder --chown=cloudvision:cloudvision /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder --chown=cloudvision:cloudvision /app/packages/database/dist ./packages/database/dist
COPY --from=builder --chown=cloudvision:cloudvision /app/packages/database/package.json ./packages/database/package.json
COPY --from=builder --chown=cloudvision:cloudvision /app/packages/database/prisma ./packages/database/prisma

USER cloudvision

EXPOSE 4100
CMD ["node", "apps/api/dist/main.js"]
