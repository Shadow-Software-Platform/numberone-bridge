# Multi-stage deterministic image pinned by SHA-256 digest
# Serves Number One Bridge + bridge-main-viewer default view on port 8080
FROM node:26.14-alpine3.24@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
COPY scripts/build-ui-3d.mjs ./scripts/build-ui-3d.mjs
RUN npm run build

FROM node:26.14-alpine3.24@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM node:26.14-alpine3.24@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f AS runtime
LABEL org.opencontainers.image.title="Number One Bridge (n1-bridge) & bridge-main-viewer" \
      org.opencontainers.image.description="Event-sourced, non-blocking aggregation bridge, real-time SSE control plane, and bridge-main-viewer on port 8080" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later" \
      org.opencontainers.image.source="https://github.com/Shadow-Software-Platform/numberone-bridge"
WORKDIR /app
ENV NODE_ENV=production \
    BRIDGE_CONTAINER=true \
    BRIDGE_SERVICE_MODE=true \
    BRIDGE_HOST=0.0.0.0 \
    BRIDGE_PORT=8080 \
    PORT=8080 \
    BRIDGE_DATA_DIR=/data \
    BRIDGE_SERVE_UI=true \
    BRIDGE_TRUST_PROXY=true \
    BRIDGE_LOG_FORMAT=json
# Apply latest Alpine security patches, install tini, and strip build-time package managers
# (npm/npx/yarn/corepack) from the runtime image to eliminate unnecessary CVE surface.
RUN apk upgrade --no-cache \
    && apk add --no-cache tini \
    && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
              /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn* /root/.npm \
    && mkdir -p /data \
    && chown node:node /data
COPY package.json LICENSE NOTICE ./
# Keep /app owned by root:root (read-only to runtime user `node`)
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY ui ./ui
RUN ln -sf /app/dist/cli.js /usr/local/bin/n1-bridge \
    && ln -sf /app/dist/cli.js /usr/local/bin/numberone-bridge \
    && ln -sf /app/dist/viewer/cli.js /usr/local/bin/bridge-main-viewer
USER node
EXPOSE 8080
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.BRIDGE_PORT || process.env.PORT || '8080') + '/api/v1/health/ready').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
ENTRYPOINT ["/sbin/tini", "--", "node", "/app/dist/cli.js"]
CMD ["serve", "--service"]
