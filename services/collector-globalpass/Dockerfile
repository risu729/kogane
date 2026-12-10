# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183

FROM mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe

WORKDIR /app
COPY container/chrome-install.mjs container/chrome-manifest.json ./
RUN node chrome-install.mjs install && rm chrome-install.mjs chrome-manifest.json
COPY container/package.json container/package-lock.json ./
RUN npm ci --omit=dev
COPY container/browser-launch.mjs ./
COPY container/server.mjs container/collect.mjs container/connect-relay.mjs container/diagnostics.mjs container/failure.mjs container/challenge.mjs container/logout.mjs container/collector-trace.mjs ./
EXPOSE 8080
CMD ["node", "server.mjs"]
