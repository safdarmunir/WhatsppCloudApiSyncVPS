# syntax=docker/dockerfile:1
# CloudVision worker — multi-stage production image. See api.Dockerfile for
# the rationale; the worker differs only in which workspace it builds and in
# exposing the health port added in Phase 3.

# ----------------------------- builder -------------------------------------
FROM node:22-alpine AS builder
WORKDIR /app

RUN apk add --no-cache openssl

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
RUN npm ci --include-workspace-root \n      --workspace @cloudvision/worker \n      --workspace @cloudvision/database \n      --workspace @cloudvision/shared

COPY . .

RUN npm run build --workspace @cloudvision/shared \
 && npm run prisma:generate --workspace @cloudvision/database \
 && npm run build --workspace @cloudvision/database \
 && npm run build --workspace @cloudvision/worker

RUN npm prune --omit=dev --include-workspace-root \n      --workspace @cloudvision/worker \n      --workspace @cloudvision/database \n      --workspace @cloudvision/shared

# ----------------------------- runtime -------------------------------------
FROM node:22-alpine AS runtime
WORKDIR /app

RUN apk add --no-cache openssl

# Created before the copies so each COPY --chown lands with correct ownership.
# A trailing `chown -R` would instead rewrite every file and store the whole
# tree a second time as a new layer.
RUN addgroup -S cloudvision && adduser -S cloudvision -G cloudvision

ENV NODE_ENV=production

COPY --from=builder --chown=cloudvision:cloudvision /app/node_modules ./node_modules
COPY --from=builder --chown=cloudvision:cloudvision /app/package.json ./package.json
COPY --from=builder --chown=cloudvision:cloudvision /app/apps/worker/dist ./apps/worker/dist
COPY --from=builder --chown=cloudvision:cloudvision /app/apps/worker/package.json ./apps/worker/package.json
COPY --from=builder --chown=cloudvision:cloudvision /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder --chown=cloudvision:cloudvision /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder --chown=cloudvision:cloudvision /app/packages/database/dist ./packages/database/dist
COPY --from=builder --chown=cloudvision:cloudvision /app/packages/database/package.json ./packages/database/package.json
COPY --from=builder --chown=cloudvision:cloudvision /app/packages/database/prisma ./packages/database/prisma

USER cloudvision

# Health endpoint (Phase 3). Never published to the host in production —
# Compose's healthcheck reaches it on the internal network.
EXPOSE 4200
CMD ["node", "apps/worker/dist/main.js"]
