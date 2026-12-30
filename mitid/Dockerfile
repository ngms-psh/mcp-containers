# Logs in with MitID and a code display. It has our own browser image inside, so the browser and its
# version are the same, but not its server or its settings.
FROM ghcr.io/ngms-psh/mcp-containers/browser@sha256:985426559fb0fba50c13541c0947f5e114cd010c7d67488aaf7f19c97ed1f86d
WORKDIR /app/mitid
COPY access.mjs gate.mjs login.mjs server.mjs services.mjs ./
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "-s", "--", "node", "server.mjs"]
CMD []
