# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183

# The build context is the repository root (`image_build_context` in
# wrangler.jsonc). There is one `bun.lock` at the root since the workspace
# migration, so a frozen install needs the root manifests plus this workspace's
# own manifest at the path the lockfile records it under. Bun installs the
# workspaces it can see and says which ones it skipped.
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d

WORKDIR /app

COPY package.json bunfig.toml bun.lock ./
COPY experiments/cloudflare-runtime-probe/package.json ./experiments/cloudflare-runtime-probe/
# Only this workspace goes into the image, so hoist its dependencies into
# /app/node_modules. The repository's isolated linker would put them under the
# workspace path instead, where the entry point below could not resolve them.
RUN bun install --frozen-lockfile --production --linker hoisted \
  --filter @kogane/cloudflare-runtime-probe

COPY experiments/cloudflare-runtime-probe/container ./container

EXPOSE 8080

CMD ["bun", "run", "container/server.ts"]
