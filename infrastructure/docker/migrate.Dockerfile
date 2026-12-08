# syntax=docker/dockerfile:1
# One-shot migration runner: applies Prisma migrations then exits. Gated by
# Compose's service_completed_successfully so api/worker never start against
# an unmigrated schema.
#
# This image legitimately needs the Prisma CLI, which is a devDependency — so
# unlike api/worker it does NOT prune. It is still multi-stage to avoid
# shipping the application source and the rest of the toolchain.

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
RUN npm ci --include-workspace-root \n      --workspace @cloudvision/database \n      --workspace @cloudvision/database \n      --workspace @cloudvision/shared

COPY . .

RUN npm run build --workspace @cloudvision/shared \
 && npm run prisma:generate --workspace @cloudvision/database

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
COPY --from=builder --chown=cloudvision:cloudvision /app/packages/database/package.json ./packages/database/package.json
COPY --from=builder --chown=cloudvision:cloudvision /app/packages/database/prisma ./packages/database/prisma
COPY --from=builder --chown=cloudvision:cloudvision /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder --chown=cloudvision:cloudvision /app/packages/shared/package.json ./packages/shared/package.json

USER cloudvision

CMD ["npm", "run", "prisma:migrate:deploy", "--workspace", "@cloudvision/database"]
