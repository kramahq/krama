# syntax=docker/dockerfile:1.7
#
# The Krama runner image (ADR-0035, ADR-0037): the runner program, the agent wrappers and the CLIs they need, to run a
# hosted run's agents in a sandbox. Multi-arch (linux/amd64 and linux/arm64): build it with
#
#   node deploy/images/scripts/build-images.mjs --image runner
#
# or, by hand from the repository root:
#
#   docker buildx build --platform linux/amd64,linux/arm64 -f deploy/images/runner/Dockerfile -t <name> .
#
# Everything that is built or installed happens in stages that run on the BUILD machine's own architecture (no emulation):
# the runner is plain JavaScript, and the wrappers are installed for the target with npm's --os/--cpu/--libc, which picks
# the native binaries of the Claude Agent SDK and the Codex CLI for it. The final stage only copies files in and adds a
# few Debian packages, then removes the package managers.

ARG NODE_IMAGE=node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

# ---- the runner program ------------------------------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS runner-build
ARG PNPM_VERSION=10.32.1
ENV HUSKY=0 CI=true
WORKDIR /src
RUN npm install --global --no-audit --no-fund pnpm@${PNPM_VERSION}
COPY . .
RUN pnpm install --frozen-lockfile --filter "@kramahq/runner-container..." \
 && pnpm --filter "@kramahq/runner-container..." build \
 && pnpm --filter @kramahq/runner-container deploy --prod --legacy /opt/krama/runner

# ---- the agent wrappers and their CLIs ---------------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS wrappers
ARG TARGETARCH
# Wrappers to leave out ("a2a-codex", ...) and extra ones to add ("a2a-copilot@3.2.0 a2a-opencode@2.3.0"; their own
# dependencies are not locked). The two default wrappers are locked by deploy/images/runner/wrappers/package-lock.json.
ARG OMIT_WRAPPERS=""
ARG EXTRA_WRAPPERS=""
WORKDIR /opt/wrappers
COPY deploy/images/runner/wrappers/package.json deploy/images/runner/wrappers/package-lock.json ./
RUN set -eu; \
    case "${TARGETARCH}" in amd64) cpu=x64;; arm64) cpu=arm64;; *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1;; esac; \
    for w in ${OMIT_WRAPPERS}; do npm pkg delete "dependencies.${w}"; done; \
    npm install --omit=dev --no-audit --no-fund --ignore-scripts --os=linux --cpu="${cpu}" --libc=glibc; \
    if [ -n "${EXTRA_WRAPPERS}" ]; then \
      npm install --no-save --omit=dev --no-audit --no-fund --ignore-scripts --os=linux --cpu="${cpu}" --libc=glibc ${EXTRA_WRAPPERS}; \
    fi; \
    rm -rf /root/.npm; \
    ls node_modules/.bin

# ---- the image -----------------------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS final
ARG RUNNER_VERSION=0.0.0
ARG SOURCE_URL=https://github.com/kramahq/krama
ARG REVISION=unknown

# Programs the agents themselves use (git for checkouts and diffs, ssh for git over ssh, ripgrep for search, ps for process
# trees) and tini to reap the processes they leave behind. Then the package managers go: nothing in a sandbox can install
# software, and a vulnerability scanner still reads the package list that stays in /var/lib/dpkg.
# `hash -r` makes the shell forget where it ran apt-get from; without it `command -v` still finds the deleted file.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates git openssh-client ripgrep procps tini; \
    groupadd --gid 10001 krama; \
    useradd --uid 10001 --gid 10001 --home-dir /home/krama --shell /bin/bash --no-create-home krama; \
    install -d -o 10001 -g 10001 -m 0700 /home/krama /workspace; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt /var/log/apt /var/log/dpkg.log /var/log/alternatives.log; \
    rm -f /usr/bin/apt /usr/bin/apt-* /usr/bin/aptitude* /usr/bin/dpkg /usr/bin/dpkg-* /usr/sbin/dpkg-*; \
    rm -rf /usr/lib/apt /usr/lib/dpkg /etc/apt; \
    rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*; \
    hash -r; \
    for tool in apt apt-get dpkg npm npx corepack yarn pip pip3; do \
      if command -v "$tool" >/dev/null 2>&1; then echo "$tool is still in the image" >&2; exit 1; fi; \
    done

COPY --from=runner-build /opt/krama/runner /opt/krama/runner
COPY --from=wrappers /opt/wrappers /opt/wrappers

ENV NODE_ENV=production \
    KRAMA_WRAPPERS=path \
    HOME=/home/krama \
    PATH=/opt/wrappers/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    KRAMA_RUNNER_DATA=/workspace/.krama \
    KRAMA_RUNNER_VERSION=${RUNNER_VERSION}

LABEL org.opencontainers.image.title="Krama runner" \
      org.opencontainers.image.description="The Krama runner with agent wrappers, for hosted sandboxes" \
      org.opencontainers.image.source="${SOURCE_URL}" \
      org.opencontainers.image.version="${RUNNER_VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.licenses="Apache-2.0"

# Not root, and nothing here is writable by it but the workspace and home: run with a read-only root file system
# (`docker run --read-only --tmpfs /tmp --tmpfs /home/krama -v <volume>:/workspace`, or readOnlyRootFilesystem in Kubernetes).
USER 10001:10001
WORKDIR /workspace
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/bin/tini", "--", "node", "/opt/krama/runner/dist/main.js"]
