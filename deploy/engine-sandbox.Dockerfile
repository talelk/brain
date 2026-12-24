# The engine sandbox image: the runner's engines (Pi, Claude, an ACP agent) and the host process that serves one of them to the runner
# over the launcher. The launcher runs it per attempt with a read-only root, no capabilities, resource limits, the attempt's folders
# (/work, /out, /state) and a network only through the egress proxy; nothing here may assume more.
# The engines' own tools run here, on the working copy: git, a shell, and the search programs Pi and Claude call (ripgrep, fd). What a
# project needs to build and test (its own toolchain) belongs in an image derived from this one, under the same name.
# A project's `setup` runs here too, so the image carries what the common ones need: bun, and a compiler, make and python3 for native
# Node modules (node-gyp). The Node headers are in the image (npm_config_nodedir), so a native build downloads nothing from nodejs.org
# and the project's `network` needs only its package registry.
# An engine script that builds a deliverable in /out can import python-docx, python-pptx, openpyxl, matplotlib and pandas (pinned, as in
# deploy/sandbox.Dockerfile); pandoc and LibreOffice are only in the tool sandbox, where doc.build runs.
# Debian 13 brings Python 3.13: a skill's scripts may ask for 3.12, which Debian 12 does not have.
# A browser is here too (Playwright 1.65.1 and its Chromium, in /opt/playwright), for the frontend-qa pack: a script run by the shell
# uses `require("playwright")` through NODE_PATH and launches Chromium with --no-sandbox (the container is already the sandbox).
# Build from the repository root: docker build -f deploy/engine-sandbox.Dockerfile -t brain-sandbox-engine .
# An ACP agent (OpenCode, a Codex ACP adapter) is not part of this image: add its binary in a derived image and name it with
# BRAIN_OPENCODE_COMMAND / BRAIN_CODEX_COMMAND there (the launcher passes no command to the container).
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6
RUN apt-get update \
 && apt-get install -y --no-install-recommends bash ca-certificates curl git ripgrep fd-find \
    build-essential python3 python3-pip fonts-noto-core \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd \
 && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir --break-system-packages python-docx==1.1.2 python-pptx==1.0.2 openpyxl==3.1.5 matplotlib==3.10.0 pandas==3.1.2
RUN corepack enable && corepack prepare pnpm@12.11.2 --activate && npm install --global tsx@4.20.6 bun@1.2.23
ENV npm_config_nodedir=/usr/local
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright NODE_PATH=/usr/local/lib/node_modules
RUN npm install --global playwright@1.65.1 && playwright install --with-deps chromium && chmod -R a+rX /opt/playwright && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY apps/runner/package.json apps/runner/
COPY packages/contracts/package.json packages/contracts/
RUN pnpm install --frozen-lockfile --filter @brain/runner...
COPY apps/runner apps/runner
COPY packages/contracts packages/contracts
ENV NODE_ENV=production BRAIN_ENGINE_HOST=1
# Stdin and stdout are the engine port; the launcher decides the user, the mounts and the network.
CMD ["tsx", "/app/apps/runner/src/engines/sandbox-host.ts"]
