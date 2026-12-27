# The API image.
#
# Built from the repository root, not from backend/api: this is a pnpm
# workspace, and the API depends on four local packages that only resolve
# when the whole workspace is present.
#
#   docker build -f infra/docker/api.Dockerfile -t influcon-api .
#
# Two stages. The first installs every dependency and compiles; the second
# keeps only what is needed to run, so the build toolchain and the test
# fixtures never reach a server.

# --- Stage 1: build ----------------------------------------------------------

FROM node:22-slim AS build

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable

WORKDIR /repo

# Manifests first, on their own layer. Dependencies change far less often
# than source does, so this layer survives most rebuilds.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/config/package.json packages/config/
COPY packages/shared/package.json packages/shared/
COPY packages/db/package.json packages/db/
COPY packages/providers/package.json packages/providers/
COPY packages/web/package.json packages/web/
COPY backend/api/package.json backend/api/
COPY backend/worker/package.json backend/worker/
COPY frontend/dashboard/package.json frontend/dashboard/
COPY frontend/console/package.json frontend/console/

# --frozen-lockfile: a lockfile that does not match the manifests is a
# mistake to stop on, not one to resolve around on a build server.
RUN pnpm install --frozen-lockfile --ignore-scripts

COPY tsconfig.base.json ./
COPY packages packages
COPY backend/api backend/api
# The worker comes too: the API can host the job workers in its own process
# (RUN_WORKERS_IN_PROCESS), which is how this runs on a host that offers no
# second always-on process.
COPY backend/worker backend/worker

RUN pnpm --filter "./packages/**" build \
  && pnpm --filter @influcon/worker build \
  && pnpm --filter @influcon/api build

# Re-resolve with the dev dependencies gone. `deploy` copies the workspace
# packages in as real directories, so the result needs no symlinks back into
# a repository that will not exist in the next stage.
#
# --legacy because pnpm 10 otherwise refuses to deploy a workspace that does
# not set inject-workspace-packages, and injecting them would rebuild every
# local package into each dependent for no gain here.
RUN pnpm --filter @influcon/api --prod deploy --legacy /app

# --- Stage 2: run ------------------------------------------------------------

FROM node:22-slim AS run

ENV NODE_ENV=production
# The platform supplies the port; 4000 is only the fallback.
ENV API_PORT=4000

# dumb-init, because Node as PID 1 does not reap children or pass on
# signals, and a container that ignores SIGTERM is killed rather than closed.
RUN apt-get update \
  && apt-get install -y --no-install-recommends dumb-init \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=build --chown=node:node /app /app

# Copied separately from the deployed package, and mode-set here rather than
# relying on the checkout: a git clone on Windows does not preserve the
# execute bit, and the failure it causes appears only at container start.
COPY --chmod=0755 infra/docker/entrypoint.sh /usr/local/bin/entrypoint.sh

USER node
EXPOSE 4000

ENTRYPOINT ["dumb-init", "--", "/usr/local/bin/entrypoint.sh"]
CMD ["node", "dist/main.js"]
