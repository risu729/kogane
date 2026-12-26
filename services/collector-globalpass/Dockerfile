# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183

FROM mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199

WORKDIR /app
COPY container/chrome-install.mjs container/chrome-manifest.json ./
RUN node chrome-install.mjs install && rm chrome-install.mjs chrome-manifest.json
COPY container/package.json container/package-lock.json ./
RUN npm ci --omit=dev
COPY container/browser-launch.mjs ./
COPY container/server.mjs container/collect.mjs container/connect-relay.mjs container/relay-access.mjs container/diagnostics.mjs container/failure.mjs container/challenge.mjs container/logout.mjs container/collector-trace.mjs container/single-submit.mjs ./
EXPOSE 8080
CMD ["node", "server.mjs"]
