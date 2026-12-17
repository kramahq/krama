# syntax=docker/dockerfile:1.7
#
# The Krama server image: the control plane and the web app, for a host or cluster that runs hosted runs in sandboxes
# (or accepts runners that dial in). It holds no agent wrappers: its agents run in the runner image. Multi-arch:
#
#   node deploy/images/scripts/build-images.mjs --image server
ARG NODE_IMAGE=node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
ARG PNPM_VERSION=10.32.1
ENV HUSKY=0 CI=true
WORKDIR /src
RUN npm install --global --no-audit --no-fund pnpm@${PNPM_VERSION}
COPY . .
RUN pnpm install --frozen-lockfile --filter "@kramahq/server..." --filter "@kramahq/ui..." \
 && pnpm --filter "@kramahq/server..." --filter "@kramahq/ui..." build \
 && pnpm --filter @kramahq/server deploy --prod --legacy /opt/krama/server \
 && cp -r apps/ui/dist /opt/krama/ui

# The agent wrappers, for agents that run on the server itself (no sandboxes configured). Same method as the runner image.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS wrappers
ARG TARGETARCH
WORKDIR /opt/wrappers
COPY deploy/images/runner/wrappers/package.json deploy/images/runner/wrappers/package-lock.json ./
RUN set -eu; \
    case "${TARGETARCH}" in amd64) cpu=x64;; arm64) cpu=arm64;; *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1;; esac; \
    npm install --omit=dev --no-audit --no-fund --ignore-scripts --os=linux --cpu="${cpu}" --libc=glibc; \
    npm install --no-save --omit=dev --no-audit --no-fund --ignore-scripts --os=linux --cpu="${cpu}" --libc=glibc a2a-claude@1.2.0 a2a-copilot@3.1.0; \
    rm -rf /root/.npm; \
    ls node_modules/.bin

FROM ${NODE_IMAGE} AS final
ARG SERVER_VERSION=0.0.0
ARG SOURCE_URL=https://github.com/kramahq/krama
ARG REVISION=unknown
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends git ca-certificates ripgrep procps; \
    rm -rf /var/lib/apt/lists/*; \
    git --version; \
    groupadd --gid 10001 krama; \
    useradd --uid 10001 --gid 10001 --home-dir /home/krama --shell /usr/sbin/nologin --no-create-home krama; \
    install -d -o 10001 -g 10001 -m 0700 /home/krama /data; \
    rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*; \
    rm -f /usr/bin/apt /usr/bin/apt-* /usr/bin/dpkg /usr/bin/dpkg-*
COPY --from=build /opt/krama/server /opt/krama/server
COPY --from=build /opt/krama/ui /opt/krama/ui
COPY --from=wrappers /opt/wrappers /opt/wrappers
ENV PATH=/opt/wrappers/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ENV NODE_ENV=production HOME=/home/krama KRAMA_HOME=/data KRAMA_HOST=0.0.0.0 KRAMA_ALLOW_REMOTE=1 KRAMA_UI_DIR=/opt/krama/ui
LABEL org.opencontainers.image.title="Krama server" \
      org.opencontainers.image.source="${SOURCE_URL}" \
      org.opencontainers.image.version="${SERVER_VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.licenses="Apache-2.0"
USER 10001:10001
WORKDIR /data
VOLUME ["/data"]
EXPOSE 4747
STOPSIGNAL SIGTERM
ENTRYPOINT ["node", "/opt/krama/server/dist/main.js"]
