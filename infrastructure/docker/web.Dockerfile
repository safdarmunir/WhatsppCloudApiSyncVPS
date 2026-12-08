# syntax=docker/dockerfile:1
# ---------------------------------------------------------------------------
# CloudVision web — multi-stage production image built on Next.js standalone
# output.
#
# `output: 'standalone'` (see apps/web/next.config.ts) makes Next trace exactly
# the modules the built app can reach and emit a self-contained server. The
# runtime stage therefore ships no node_modules of its own and no source —
# the previous single-stage image carried the entire workspace dependency tree
# plus the full toolchain.
# ---------------------------------------------------------------------------

# ----------------------------- builder -------------------------------------
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/ui/package.json packages/ui/package.json

RUN npm ci

COPY . .

# Inlined into the client bundle by `next build` — must be build ARGs, because
# Next replaces process.env.NEXT_PUBLIC_* at build time, not at container
# start. These are Meta's public identifiers, never secrets (see .env.example).
ARG NEXT_PUBLIC_META_APP_ID
ARG NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID
ARG NEXT_PUBLIC_META_GRAPH_API_VERSION
ENV NEXT_PUBLIC_META_APP_ID=$NEXT_PUBLIC_META_APP_ID
ENV NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID=$NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID
ENV NEXT_PUBLIC_META_GRAPH_API_VERSION=$NEXT_PUBLIC_META_GRAPH_API_VERSION

# Build for production so Next emits an optimised bundle and the standalone
# server.
ENV NODE_ENV=production
RUN npm run build --workspace @cloudvision/shared \
 && npm run build --workspace @cloudvision/web

# ----------------------------- runtime -------------------------------------
FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production
# Next reads these at runtime; the port must match the Compose port mapping.
ENV PORT=3100
ENV HOSTNAME=0.0.0.0

RUN addgroup -S cloudvision && adduser -S cloudvision -G cloudvision

# The standalone bundle keeps the workspace layout, so the server entrypoint
# lives at apps/web/server.js. Static assets and public/ are NOT included in
# the standalone output by design and must be copied alongside it.
COPY --from=builder --chown=cloudvision:cloudvision /app/apps/web/.next/standalone ./
COPY --from=builder --chown=cloudvision:cloudvision /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=builder --chown=cloudvision:cloudvision /app/apps/web/public ./apps/web/public

USER cloudvision

EXPOSE 3100
CMD ["node", "apps/web/server.js"]
