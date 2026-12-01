# Build only after separate environment-preparation authorization. No build was run.
# NODE_IMAGE must be a reviewed Node 22.23.4 linux/amd64 image pinned by @sha256.
ARG NODE_IMAGE
FROM ${NODE_IMAGE} AS build
ARG NODE_IMAGE
RUN node -e "if(process.versions.node!=='22.23.4'||!/@sha256:[a-f0-9]{64}$/.test(process.env.NODE_IMAGE??''))process.exit(64)"
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src/ ./src/
COPY fixtures/mcp-server.mjs ./fixtures/mcp-server.mjs
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM ${NODE_IMAGE} AS runtime
ARG SOURCE_DIGEST
LABEL org.agentrepro.source-sha256=${SOURCE_DIGEST}
WORKDIR /app
COPY --from=build --chown=10001:10001 /app/package.json ./package.json
COPY --from=build --chown=10001:10001 /app/node_modules ./node_modules
COPY --from=build --chown=10001:10001 /app/dist/src ./dist/src
COPY --from=build --chown=10001:10001 /app/fixtures ./fixtures
ENV HOME=/tmp TMPDIR=/tmp NODE_ENV=production
USER 10001:10001
ENTRYPOINT ["/usr/local/bin/node"]
CMD ["/app/dist/src/lab/worker-main.js"]
