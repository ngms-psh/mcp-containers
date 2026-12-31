# Reads a person's mail in Digital Post and e-Boks. access.mjs is from our own browser image, so everyone
# checks who calls in the same way. Build ../browser first.
ARG BROWSER=browser
FROM ${BROWSER} AS browser

FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=browser /app/front/access.mjs ./
COPY digitalpost-mcp ./digitalpost-mcp
COPY server.mjs login.mjs digital_post.mjs e_boks.mjs http.mjs refused.mjs vault.mjs LICENSE.digitalpost-mcp ./
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
