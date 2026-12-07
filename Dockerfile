# syntax=docker/dockerfile:1
# Three images from one file. Dokploy picks one with "Docker Build Stage" (docs/DOKPLOY.md):
#
#   web     the Next.js site                         port 3000
#   api     the keeper's read-only API               port 8787
#   keeper  the worker that watches and pays         no port
#
# Each runs as a Docker Swarm service that is updated start-first: the new
# version starts and proves healthy before the old one is stopped.

FROM node:26-bookworm-slim AS base
ENV NEXT_TELEMETRY_DISABLED=1 CI=true
RUN npm install -g pnpm@10.11.0 --no-audit --no-fund
WORKDIR /app

# Only the package manifests, so the dependency layers are rebuilt when a
# dependency changes and not on every code change.
FROM base AS manifests
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/
COPY apps/keeper/package.json apps/keeper/
COPY packages/shared/package.json packages/shared/

# ─────────────────────────────── website ───────────────────────────────────

FROM manifests AS web-dependencies
RUN pnpm install --frozen-lockfile --filter "@app/web..."

FROM web-dependencies AS web-build
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/web apps/web
# Next.js bakes NEXT_PUBLIC_* into the site when it is built, so these are
# build arguments, not runtime settings. None of them is a secret.
#
# The network is the test network unless a build says "mainnet": a build with
# nothing set can never point the terminal at real money.
ARG NEXT_PUBLIC_VENUE_NETWORK=testnet
# Our id on Orderly. Empty on the test network means Orderly's own "demo" id.
ARG NEXT_PUBLIC_BROKER_ID=
# The Solana RPC the browser uses. Empty means the public one, which is slow
# and rate-limited: set a paid one for mainnet. A browser can read this
# address, so it must be one that is safe to publish (locked to this domain).
ARG NEXT_PUBLIC_SOLANA_RPC=
ARG NEXT_PUBLIC_KEEPER_URL=https://api.mayday.fast
ARG NEXT_PUBLIC_SITE_URL=https://mayday.fast
# The collector wallet's public address: the only wallet /admin/launch opens
# for. Empty keeps that page shut on mainnet.
ARG NEXT_PUBLIC_COLLECTOR_ADDRESS=
# A new id per build: a browser still on the previous version reloads on its
# next navigation instead of mixing old and new code.
ARG DEPLOYMENT_ID
ENV NEXT_PUBLIC_VENUE_NETWORK=$NEXT_PUBLIC_VENUE_NETWORK \
    NEXT_PUBLIC_BROKER_ID=$NEXT_PUBLIC_BROKER_ID \
    NEXT_PUBLIC_SOLANA_RPC=$NEXT_PUBLIC_SOLANA_RPC \
    NEXT_PUBLIC_KEEPER_URL=$NEXT_PUBLIC_KEEPER_URL \
    NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL \
    NEXT_PUBLIC_COLLECTOR_ADDRESS=$NEXT_PUBLIC_COLLECTOR_ADDRESS
RUN cd apps/web \
 && NEXT_DEPLOYMENT_ID="${DEPLOYMENT_ID:-$(date +%s)}" pnpm build \
 && rm -rf .next/cache \
 && mv .next/static static-build

FROM manifests AS web-production-dependencies
RUN pnpm install --frozen-lockfile --prod --filter "@app/web..."

FROM node:26-bookworm-slim AS web
WORKDIR /app
ENV NODE_ENV=production PORT=3000 NEXT_TELEMETRY_DISABLED=1
COPY --from=web-production-dependencies --chown=node:node /app ./
COPY --chown=node:node packages/shared ./packages/shared
COPY --chown=node:node apps/web/next.config.ts apps/web/tsconfig.json ./apps/web/
COPY --chown=node:node apps/web/public ./apps/web/public
COPY --chown=node:node deploy ./deploy
COPY --from=web-build --chown=node:node /app/apps/web/.next ./apps/web/.next
COPY --from=web-build --chown=node:node /app/apps/web/static-build ./apps/web/static-build
# .next/static is filled at start (deploy/publish-static.mjs); a Dokploy
# volume mounted there keeps earlier builds' files for pages still open.
RUN mkdir -p apps/web/.next/static && chown node:node apps/web/.next/static
USER node
EXPOSE 3000
HEALTHCHECK --interval=5s --timeout=3s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["sh", "/app/deploy/start-web.sh"]

# ─────────────────────────── keeper and its API ────────────────────────────
# Both run the TypeScript source directly, as in development. They share one
# SQLite file, kept on a volume mounted at /app/apps/keeper/data.

FROM manifests AS keeper-dependencies
RUN pnpm install --frozen-lockfile --filter "@app/keeper..."

FROM node:26-bookworm-slim AS keeper-base
WORKDIR /app
ENV NODE_ENV=production
COPY --from=keeper-dependencies --chown=node:node /app ./
COPY --chown=node:node tsconfig.base.json ./
COPY --chown=node:node packages/shared ./packages/shared
COPY --chown=node:node apps/keeper/tsconfig.json ./apps/keeper/
COPY --chown=node:node apps/keeper/src ./apps/keeper/src
RUN mkdir -p apps/keeper/data && chown node:node apps/keeper/data
USER node
WORKDIR /app/apps/keeper
# The kill switch lives on the shared volume: create this file from either
# container's terminal and every transfer stops, across updates too.
ENV KILL_FILE=/app/apps/keeper/data/KILL

FROM keeper-base AS api
ENV API_PORT=8787
EXPOSE 8787
# Alive means "this server answers". 503 is its answer before the keeper has
# created the database on a first deploy, and that is not a broken container.
HEALTHCHECK --interval=5s --timeout=3s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.API_PORT || 8787) + '/v1/health').then(r => process.exit(r.status === 200 || r.status === 503 ? 0 : 1), () => process.exit(1))"]
CMD ["node", "--import", "tsx", "src/api.ts"]

FROM keeper-base AS keeper
# No port: the keeper keeps this file fresh while it is alive. A standby (the
# new keeper during an update, waiting for the old one to let go of the
# database) counts as healthy, which is what lets the update proceed.
ENV KEEPER_HEALTH_FILE=/tmp/keeper.health
HEALTHCHECK --interval=5s --timeout=3s --start-period=30s --retries=3 \
  CMD ["node", "-e", "const s = require('fs').statSync(process.env.KEEPER_HEALTH_FILE); process.exit(Date.now() - s.mtimeMs < 20000 ? 0 : 1)"]
CMD ["node", "--import", "tsx", "src/keeper.ts"]
