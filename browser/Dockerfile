# Microsoft's browser with an MCP server. The only thing we add is the settings, which send all
# traffic to the tunnel in the same app.
FROM mcr.microsoft.com/playwright/mcp:v0.0.88@sha256:e2b408bd18452f9fcdbdda0d00c8377c430aaa6525cdc647e06557e4ec240fd3
COPY config.json /home/node/config.json
EXPOSE 8931
CMD ["--config", "/home/node/config.json", "--host", "0.0.0.0", "--port", "8931"]
