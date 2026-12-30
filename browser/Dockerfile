# Microsoft's browser with an MCP server. We add the settings, which send all traffic to the tunnel in
# the same app, and the program that stands in front of it (front.mjs), which runs in a container of its own.
FROM mcr.microsoft.com/playwright/mcp:v0.0.88@sha256:e2b408bd18452f9fcdbdda0d00c8377c430aaa6525cdc647e06557e4ec240fd3 AS base

FROM base AS packages
USER root
WORKDIR /app/front
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM base
COPY config.json /home/node/config.json
COPY --from=packages /app/front/node_modules /app/front/node_modules
COPY access.mjs front.mjs /app/front/
EXPOSE 8080 8931
# Without the header, code that gets out of a page can't ask Azure for the app's identity.
ENTRYPOINT ["/usr/bin/env", "-u", "IDENTITY_HEADER", "/usr/bin/tini", "-s", "--", "node"]
CMD ["/app/cli.js", "--headless", "--browser", "chromium", "--no-sandbox", "--config", "/home/node/config.json", "--host", "127.0.0.1", "--port", "8931"]
