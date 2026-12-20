# syntax=docker/dockerfile:1
# One image for every zerg server. The command picks which one runs:
#   bun apps/api/src/server.ts      API plane (the default)
#   bun apps/crons/src/index.ts     crons master
#   bun apps/compute/src/index.ts   compute area
#   bun scripts/migrate.ts          apply database migrations, then exit

# pi, the harness the compute area starts for each run, is a Node program
# (Node 22.19 or newer). Only the node binary is taken from this image.
FROM node:22-bookworm-slim AS node

FROM oven/bun:1.3.14-slim
COPY --from=node /usr/local/bin/node /usr/local/bin/node
# fail the build here, not at the first background run, if node cannot start on this base
RUN node --version

WORKDIR /app
COPY . .
# The lockfile decides every version. The cache mount keeps downloaded packages between builds.
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile

# The image ships with an unprivileged user; nothing at run time writes outside its home.
USER bun
ENV NODE_ENV=production
EXPOSE 8787
CMD ["bun", "apps/api/src/server.ts"]
