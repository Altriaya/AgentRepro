# Build this layer only during approved image preparation.
ARG NODE_IMAGE
ARG RUNNER_IMAGE
FROM ${NODE_IMAGE} AS inspector-dependencies
WORKDIR /opt/agentrepro-inspector
COPY container/inspector/package.json container/inspector/package-lock.json ./
RUN node -e 'const bytes = require("node:fs").readFileSync("package-lock.json"); if (process.versions.node !== "22.23.4" || require("node:crypto").createHash("sha256").update(bytes).digest("hex") !== "77f2f7e6eb0fcd4075c9ca94a61788a8bcb0a1d782c265b5e6d4c6aa80d73945") process.exit(64)'
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM ${RUNNER_IMAGE} AS inspector-runtime
COPY --from=inspector-dependencies --chown=10001:10001 /opt/agentrepro-inspector /opt/agentrepro-inspector
LABEL org.agentrepro.inspector-version="2.15.0" \
      org.agentrepro.inspector-lock-sha256="77f2f7e6eb0fcd4075c9ca94a61788a8bcb0a1d782c265b5e6d4c6aa80d73945"
