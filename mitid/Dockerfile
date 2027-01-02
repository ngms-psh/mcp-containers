# Logs in with MitID and a code display. It has our own browser image inside, so the browser and its
# version are the same, but not its server or its settings. Build ../browser first.
ARG BROWSER=browser
FROM ${BROWSER} AS browser
FROM browser
WORKDIR /app/mitid
COPY --from=browser /app/front/access.mjs /app/front/gate.mjs /app/front/site.mjs ./
COPY --from=browser /app/front/node_modules ./node_modules
COPY login.mjs login_http.mjs proof.mjs requests.mjs server.mjs services.mjs terms.mjs LICENSES ./
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "-s", "--", "node", "server.mjs"]
CMD []
