# The Governor: the API and the built web app in one process (docs/architecture.md section 1).
# It runs from its bundle (scripts/bundle.mjs), which holds its code and its libraries; only the database driver is installed beside it. The
# packs it ships with are in the image (/app/packs). Data lives outside it, on /data. Runners and the launcher are not in this image: they
# run on a runner host.
FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS build

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@12.11.2 --activate

WORKDIR /app
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/contracts packages/contracts
COPY apps/governor apps/governor
COPY apps/web apps/web
# The root package holds the bundler. Beside it only what the Governor and the web app need is installed: the engines belong to the runner.
RUN pnpm install --frozen-lockfile --filter brain-monorepo --filter "@brain/governor..." --filter "@brain/web..." \
  && pnpm --filter @brain/web build
COPY scripts/bundle.mjs scripts/
RUN node scripts/bundle.mjs governor \
  && mkdir /runtime && cp -RL apps/governor/node_modules/better-sqlite3 /runtime/better-sqlite3

FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530

WORKDIR /app
# jemalloc in place of the C library's allocator (docs/architecture.md section 11): the reading thread, started and ended many times a day,
# left about 20 MB of freed blocks in the C library's pool, which that library never gives back by itself; jemalloc gives freed pages back
# within a second. It comes from the base image's own Debian archive (about 1 MB) and is linked to a path that is the same on every
# architecture.
RUN apt-get update \
  && apt-get install -y --no-install-recommends libjemalloc2 \
  && rm -rf /var/lib/apt/lists/* \
  && ln -s "$(dpkg -L libjemalloc2 | grep '/libjemalloc\.so\.2$')" /usr/local/lib/libjemalloc.so.2 \
  && dpkg-query -W libjemalloc2
COPY --from=build /runtime/better-sqlite3 node_modules/better-sqlite3
COPY --from=build /app/apps/governor/dist apps/governor/dist
COPY --from=build /app/apps/web/dist apps/web/dist
COPY packs packs

# The commit this image is built from (scripts/deploy-demo.sh passes it).
ARG BRAIN_COMMIT=""
ENV BRAIN_COMMIT=$BRAIN_COMMIT

ENV NODE_ENV=production \
    HOME=/tmp \
    BRAIN_DATA_DIR=/data \
    PORT=3100 \
    BRAIN_BIND_HOST=0.0.0.0 \
    BRAIN_BASE_URL=http://localhost:3100 \
    LD_PRELOAD=/usr/local/lib/libjemalloc.so.2 \
    MALLOC_CONF=narenas:1,background_thread:true,dirty_decay_ms:1000,muzzy_decay_ms:0
# A library that cannot be preloaded is only a warning, and Node would run on the C library's allocator with none of its settings: the
# build fails instead unless jemalloc is mapped in a Node started as the Governor is, and its settings are taken without a complaint.
RUN node -e "const maps = require('node:fs').readFileSync('/proc/self/maps', 'utf8'); process.exit(maps.includes('libjemalloc') ? 0 : 1)" 2>/tmp/allocator \
  && test ! -s /tmp/allocator && rm /tmp/allocator

RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3100
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:3100/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
WORKDIR /app/apps/governor
# The flags of scripts/bundle.mjs (with jemalloc above in place of its MALLOC_ settings), so that an idle Governor gives memory back.
CMD ["node", "--max-semi-space-size=1", "--optimize-for-size", "--v8-pool-size=1", "--no-sparkplug", "dist/main.mjs"]
