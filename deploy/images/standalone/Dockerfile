# syntax=docker/dockerfile:1.7
#
# Krama in one container: the server, the web app and every agent backend, ready to run. Nothing is downloaded when it
# runs. For a test instance or `docker run` and try it; a production deployment runs agents in sandboxes instead.
ARG NODE_IMAGE=node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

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

FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS wrappers
ARG TARGETARCH
WORKDIR /opt/wrappers
COPY deploy/images/standalone/wrappers/package.json deploy/images/standalone/wrappers/package-lock.json ./
RUN set -eu; \
    case "${TARGETARCH}" in amd64) cpu=x64;; arm64) cpu=arm64;; *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1;; esac; \
    npm ci --omit=dev --no-audit --no-fund --ignore-scripts --os=linux --cpu="${cpu}" --libc=glibc; \
    bin="node_modules/opencode-linux-${cpu}/bin/opencode"; \
    test -f "$bin"; chmod 0755 "$bin"; ln -sf "../opencode-linux-${cpu}/bin/opencode" node_modules/.bin/opencode; \
    rm -rf /root/.npm

FROM ${NODE_IMAGE} AS final
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates git openssh-client ripgrep procps tini python3 python3-venv; \
    rm -rf /var/lib/apt/lists/*; \
    groupadd --gid 10001 krama; \
    useradd --uid 10001 --gid 10001 --home-dir /home/krama --shell /bin/bash --no-create-home krama; \
    install -d -o 10001 -g 10001 -m 0700 /home/krama /data
COPY --from=wrappers /opt/wrappers /opt/wrappers
# The wrappers start the bridge an agent calls other agents through with `npx -y a2a-mcp-skillmap@<version>`, and npx goes
# to the registry for a versioned name even when that version is installed. So it is installed here (the version the locked
# wrappers ask for), and an `npx` earlier on PATH starts it directly. Every other npx call is npm's own.
RUN set -eux; \
    v="$(sed -n 's/.*SKILLMAP_PACKAGE_VERSION = "\([^"]*\)".*/\1/p' /opt/wrappers/node_modules/@a2a-wrapper/core/dist/sub-agents/version.js)"; \
    test -n "$v"; \
    npm install --global --no-audit --no-fund "a2a-mcp-skillmap@$v"; \
    rm -rf /root/.npm; \
    printf '#!/bin/sh\nif [ "$1" = "-y" ] && [ "$2" = "a2a-mcp-skillmap@%s" ]; then shift 2; exec /usr/local/bin/a2a-mcp-skillmap "$@"; fi\nexec /usr/local/bin/npx "$@"\n' "$v" > /usr/local/sbin/npx; \
    chmod 0755 /usr/local/sbin/npx
# Antigravity's SDK is Python: its environment is built here, not on first use.
RUN set -eux; \
    python3 -m venv /opt/antigravity-venv; \
    /opt/antigravity-venv/bin/pip install --no-cache-dir -r /opt/wrappers/node_modules/a2a-antigravity/requirements.txt; \
    /opt/antigravity-venv/bin/python -c 'import google.antigravity'; \
    printf '#!/bin/sh\nexport A2A_ANTIGRAVITY_VENV=/opt/antigravity-venv\nexec node /opt/wrappers/node_modules/a2a-antigravity/dist/cli.js "$@"\n' > /usr/local/bin/a2a-antigravity; \
    chmod 0755 /usr/local/bin/a2a-antigravity
COPY --from=build /opt/krama/server /opt/krama/server
COPY --from=build /opt/krama/ui /opt/krama/ui
COPY --chmod=0755 deploy/images/standalone/entrypoint.sh /opt/krama/entrypoint.sh
ARG REVISION=unknown
ENV NODE_ENV=production HOME=/home/krama KRAMA_HOME=/data KRAMA_HOST=0.0.0.0 KRAMA_ALLOW_REMOTE=1 KRAMA_UI_DIR=/opt/krama/ui \
    KRAMA_WRAPPERS=path \
    PATH=/usr/local/sbin:/usr/local/bin:/opt/wrappers/node_modules/.bin:/usr/sbin:/usr/bin:/sbin:/bin
LABEL org.opencontainers.image.title="Krama standalone" \
      org.opencontainers.image.source="https://github.com/kramahq/krama" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.licenses="Apache-2.0"
USER 10001:10001
WORKDIR /data
VOLUME ["/data"]
EXPOSE 4747
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/krama/entrypoint.sh"]
