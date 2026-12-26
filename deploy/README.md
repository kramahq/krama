# deploy/

Deployment assets for Krama (ADR-0037): the container images and the Kubernetes runbook. The Helm chart is in its own
repository, [`kramahq/krama-helm`](https://github.com/kramahq/krama-helm).

| Path                              | What it is                                                                                                                       |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `images/runner/`                  | The runner image: the runner program, the `a2a-claude` and `a2a-codex` wrappers and the CLIs they use.                           |
| `images/server/`                  | The server image: the control plane and the web app.                                                                             |
| `kubernetes/RUNBOOK.md`           | Hosted sandboxes on Kubernetes: gVisor, loading the runner image, agent-sandbox (pinned), MicroK8s and k3s notes, the first run. |
| `images/versions.json`            | Every pinned version: Node (with its image digest), pnpm and the wrappers.                                                       |
| `images/scripts/build-images.mjs` | Builds the images for `linux/amd64` and `linux/arm64`. Plain Node: the release pipeline calls it.                                |

## Two ways to deploy

- **Standalone.** One container (`images/standalone/`): the server, the web app and all five agent backends (Claude,
  Codex, Copilot, OpenCode, Antigravity). Krama spawns agents as child processes in that container. Everything is in the
  image; nothing is installed at runtime. For a test instance, a small team or `docker run` and try it. Agents share the
  container with the server, so there is no isolation between them.
- **Sandboxed (production).** The slim server image, and agents in their own containers, one sandbox per run, from the
  runner image through the Docker or Kubernetes provisioner (below).

## The images

### Runner (`ghcr.io/kramahq/runner`)

The same runner a person runs on their machine, as a container's main program. It dials out to the control plane with a
one-time join token, runs the agents of one run, and stops them on `SIGTERM`.

- **Base:** `node:24.24.0-bookworm-slim`, pinned by digest (`versions.json`). Debian, glibc: the Claude Agent SDK and the
  Codex CLI ship native Linux binaries for glibc on both architectures.
- **Wrappers:** `a2a-claude@1.4.0` and `a2a-codex@2.3.0`, locked with their dependencies by
  `images/runner/wrappers/package-lock.json`. A test keeps these equal to the versions the backend descriptors in
  `runner/agent-runtime/src/backends/` ask for. Others are optional (`--extra-wrappers a2a-copilot,a2a-opencode`; their
  dependencies are not locked). `a2a-antigravity` needs Python and is not in the image.
- **Size:** about 1 GB on disk (about 400 MB compressed), nearly all of it the two native CLIs.
- **Non-root, read-only friendly:** numeric user `10001`, nothing writable by it except `/workspace` and `/home/krama`.
  Run it with a read-only root file system, `/tmp` and `/home/krama` in memory and `/workspace` as a volume.
- **No package manager:** `apt`, `dpkg`, `npm`, `npx`, `corepack` and `yarn` are removed in the last stage, and the build
  fails if one is still there. Git, ssh, ripgrep, ps and tini stay for the agents.
- **Environment it reads:** `KRAMA_CONTROL_URL`, `KRAMA_JOIN_TOKEN` (or `KRAMA_JOIN_TOKEN_FILE`), `KRAMA_RUNNER_ID`,
  and optionally `KRAMA_ORG_ID`, `KRAMA_RUN_ID`, `KRAMA_MAX_AGENTS`, `KRAMA_BACKENDS`, `KRAMA_LINK_LOST_EXIT_MS`.
  Hosted agents get their API keys from the control plane's secret broker; none is ever put in the image or its environment.

> **How it connects.** The runner dials `KRAMA_CONTROL_URL` (`GET /api/v1/runners/connect`) with the `@kramahq/runner-ws`
> WebSocket connector, presenting its join token as the bearer credential. The server accepts that credential whenever a
> provisioner is configured, and admits the runner as `hosted` for its one run. `ws://` to a host that is not loopback is
> refused by the connector, so the Docker adapter sets `KRAMA_ALLOW_INSECURE_LINK=1` when the control URL is `ws://`
> (the token then crosses the container network in clear: use `wss://` anywhere else). The token is temporary and works
> once: if the link drops the runner exits after `KRAMA_LINK_LOST_EXIT_MS` and the sandbox ends. A later release replaces both the
> token and this behaviour with the runner's own identity (ADR-0038).

### Server (`ghcr.io/kramahq/server`)

The control plane and the web app. It holds no wrappers: with the Docker provisioner its agents run in runner containers.
It listens on `0.0.0.0:4747` inside the container and keeps its data in the volume `/data`.

## Building

You need Docker with buildx (or Podman 4.1+). The build runs on your machine's own architecture (no emulation): the
runner is JavaScript, and npm installs the wrappers' native binaries for the target.

```sh
# Check that both images build for both architectures (the result stays in the build cache).
node deploy/images/scripts/build-images.mjs

# One image, for the machine you are on, into the local image store.
node deploy/images/scripts/build-images.mjs --image runner --tag dev --platform linux/amd64 --load
node deploy/images/scripts/build-images.mjs --image runner --tag dev --platform linux/arm64 --load   # on an arm64 host

# A multi-arch image as an OCI archive (import it on a host with `docker load` or `ctr images import`).
node deploy/images/scripts/build-images.mjs --image runner --tag 0.1.0 --oci-dir ./out

# Release: build both architectures and push one multi-arch tag (log in to the registry first).
node deploy/images/scripts/build-images.mjs --tag 0.1.0 --registry ghcr.io/kramahq --push
```

`--dry-run` prints the commands. The same build by hand, from the repository root:

```sh
docker buildx build --platform linux/amd64,linux/arm64 -f deploy/images/runner/Dockerfile -t krama/runner:dev .
```

On a machine that is not the architecture you build for, a multi-platform build needs a builder that can do it (`docker
buildx create --use`); nothing in these Dockerfiles runs target code, so QEMU is not needed.

Nothing here pushes unless you pass `--push`.

## Running the server with Docker provisioning

Runs of the packs you name get a sandbox container each, from the runner image, started through the Docker Engine API
(Docker, or Podman's compatible socket). Every other run uses the in-process runner as before.

```sh
docker run -d --name krama -p 4747:4747 -v krama-data:/data \
  -v /var/run/docker.sock:/var/run/docker.sock --group-add "$(stat -c %g /var/run/docker.sock)" \
  -e KRAMA_PROVISIONER=docker \
  -e KRAMA_RUNNER_IMAGE=ghcr.io/kramahq/runner:0.1.0 \
  -e KRAMA_RUNNER_CONTROL_URL=ws://host.docker.internal:4747/api/v1/runners/connect \
  -e KRAMA_HOSTED_PACKS='*' \
  --add-host host.docker.internal:host-gateway \
  ghcr.io/kramahq/server:0.1.0
```

Or the server from source, with the engine on the same machine:

```sh
node apps/server/dist/main.js --provisioner docker --runner-image krama/runner:dev --hosted-packs '*' \
  --runner-control-url ws://host.docker.internal:4747/api/v1/runners/connect
```

| Setting (flag / environment)                                 | Meaning                                                                                                                                                                                           |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--provisioner` / `KRAMA_PROVISIONER`                        | `inprocess` (default) or `docker`.                                                                                                                                                                |
| `--runner-image` / `KRAMA_RUNNER_IMAGE`                      | The runner image. Pin a version or digest, and move it to the new version whenever you update the server.                                                                                         |
| `--hosted-packs` / `KRAMA_HOSTED_PACKS`                      | `*`, or the ids of the packs whose runs are hosted. **Deprecated:** a server-wide `hosted` placement default for the packs it names; prefer `placement` in the pack or on the run. Default: none. |
| `--hosted-auto` / `KRAMA_HOSTED_AUTO`                        | Let automatic placement host an agent that has an organisation credential (an API key). Default: off.                                                                                             |
| `--runner-control-url` / `KRAMA_RUNNER_CONTROL_URL`          | Where a sandbox dials the control plane. Default: the public URL, or `host.docker.internal:<port>`, with `/api/v1/runners/connect`.                                                               |
| `--docker-host` / `KRAMA_DOCKER_HOST` (or `DOCKER_HOST`)     | `unix:///var/run/docker.sock`, `npipe:////./pipe/docker_engine`, `tcp://host:2375`, or Podman's `unix:///run/user/1000/podman/podman.sock`.                                                       |
| `KRAMA_DOCKER_NETWORK`, `KRAMA_DOCKER_OWNER`                 | The sandbox network (default `krama-sandbox`) and the owner label that keeps two servers on one daemon apart.                                                                                     |
| `KRAMA_DOCKER_RUNTIME`                                       | An OCI runtime with stronger isolation: `runsc` (gVisor) or `kata`.                                                                                                                               |
| `KRAMA_DOCKER_PULL`, `KRAMA_SANDBOX_WORKSPACE`               | `missing` (default), `never` or `always`; `volume` (default) or `tmpfs`.                                                                                                                          |
| `KRAMA_SANDBOX_CPUS`, `_MEMORY_MB`, `_PIDS`, `_LIFETIME_SEC` | Defaults for each sandbox (1 CPU, 2048 MiB, 512 processes, 6 hours); ceilings 4, 8192, 2048, 24 hours.                                                                                            |

What happens: when the first agent of a hosted run is placed, the server mints a one-use join token for that
organisation, run and runner, creates and starts the container, and waits for the runner to connect; the run's agents then
start on it (only API-key or cloud-credential agents: never a subscription login). When the run ends, or the server stops,
the container and its workspace volume are removed. At start the server removes sandboxes an earlier server left behind
(matched by the owner label), and a sandbox is removed after its lifetime whatever happens.

**What the container is allowed (the Docker adapter):** not privileged; all capabilities dropped; `no-new-privileges`;
user `10001`; read-only root, a per-run workspace volume, `/tmp` and `/home/krama` in memory; memory (no swap), CPU and
process limits; no published ports, no host mounts; a private bridge network with traffic between sandboxes switched off;
logs capped at 20 MB. The join token is only in the container's environment: never in a label, a log line or an error
message, and the runner removes it from its own environment once read.

**Network limits are what Docker can do alone.** Docker cannot filter a container's outbound traffic by itself. Sandboxes can
reach the internet (they need the model APIs and git hosts), the control plane, and the host's other services. Close that
at the host firewall, for example on Linux for the `krama-sandbox` network (find its bridge with `docker network inspect`):

```sh
# Never the cloud metadata address, and only the control plane's port on the host.
iptables -I DOCKER-USER -s <sandbox-subnet> -d 169.254.169.254 -j DROP
iptables -I DOCKER-USER -s <sandbox-subnet> -d <host-ip> -p tcp ! --dport 4747 -j DROP
```

Granting the server access to the Docker socket is granting it root on that host. For anything beyond a single trusted
machine use rootless Podman, a socket proxy that allows only the container, volume and network calls, or the Kubernetes
provisioner (`--provisioner kubernetes`, below).

## Running the server with Kubernetes provisioning

`--provisioner kubernetes` creates one sandbox per hosted run in a namespace per organisation (a ResourceQuota, a LimitRange and a
default-deny NetworkPolicy that allows DNS, the control plane and what you name; the cloud metadata address is always blocked),
with `runtimeClassName: gvisor`, non-root, a read-only root, no service-account token and resource limits. The join token is in
a Secret the pod mounts as a file, never in a label, an annotation, the pod's environment or a log. Two modes: `pod` (a plain
Pod) and `agent-sandbox` (the Kubernetes SIG Apps project, with optional per-organisation warm pools). The settings, the Helm
chart, the RBAC and the first run on MicroK8s or k3s are in [`kubernetes/RUNBOOK.md`](kubernetes/RUNBOOK.md).

### Several replicas (`replicaCount` above 1)

Replicas share one Postgres database and nothing else is needed to tell them apart: no session affinity, no leader.

- **Runs.** A run is driven by one replica at a time, which holds a lease on it (a row in `run_leases`: holder, fencing token,
  expiry), renewed every `replicas.leaseSeconds / 3`. A replica that dies is replaced for its runs when the lease lapses
  (about `leaseSeconds`), or at once when it shuts down cleanly: the replica that takes a run recovers it as after a crash
  (ADR-0030). A command for a run another replica drives (pause, resume, stop, a decision) is carried out there.
- **Runners.** A runner connects to any replica. The others see it (`GET /api/v1/runners`, placement, the grace period), send it
  control requests and A2A streams through the replica that holds its socket, and receive its events; an agent's call for a run
  another replica drives is served by that replica. Revoking a runner ends its link on every replica. Everything between replicas
  goes through the database's `LISTEN/NOTIFY` (the `ReplicaBus` port; NATS or Redis can replace it later).
- **Probes.** `/healthz` (alive) and `/readyz` (the database answers, this replica has joined the others, it is not shutting
  down), with a PodDisruptionBudget and a rolling update with no unavailable pod.
- **Operations and idempotency keys.** `GET /operations/{id}` and a repeated `Idempotency-Key` are answered by any replica. When
  the replica doing the work dies, its operation ends as failed (`Interrupted`) after about `leaseSeconds`, and a key it had not
  answered is refused with 409 for a day, because the request may have been carried out: look, then use a new key.
- **What it needs.** `databaseUrl`, one `identityKey`, one `KRAMA_TOKEN`, and a place for files that every replica reaches: object
  storage (`KRAMA_OBJECT_STORE`), and then `/data` is each pod's own and may be empty, or a data volume every pod can write
  (`ReadWriteMany`).
- **Not shared.** A runner that reconnects to another replica starts a new session (its in-flight work is reconciled, as after any
  reset).

### Tests

The adapter's unit tests use an in-memory engine and need no Docker. A real-daemon test runs with `KRAMA_SLOW_TESTS=1` and
is skipped when no daemon answers (`KRAMA_TEST_DOCKER_IMAGE` picks the image it uses in place of the runner image).
