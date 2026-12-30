# Logs in with MitID and a code display. It has our own browser image inside, so the browser and its
# version are the same, but not its server or its settings. Build ../browser first.
ARG BROWSER=browser
FROM ${BROWSER}
WORKDIR /app/mitid
COPY access.mjs gate.mjs login.mjs server.mjs services.mjs ./
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "-s", "--", "node", "server.mjs"]
CMD []
