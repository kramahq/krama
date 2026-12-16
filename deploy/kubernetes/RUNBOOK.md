# Running hosted sandboxes on Kubernetes: runbook

For the first run on a real cluster: `mars` (one node, MicroK8s v1.35, x86_64, RuntimeClass `gvisor` with handler `runsc`
already created) and later `oci-k8s-host` (k3s, arm64). Nothing here has run against a cluster yet: the adapter is tested
against a mocked API. Each step says how to see that it worked, and what to look at when it did not.

What you are starting: `krama-server --provisioner kubernetes`. When a hosted run's first agent is placed, the server
creates (on first use) the organisation's namespace, then one sandbox (a Pod, or an agent-sandbox `Sandbox`) in it from the
runner image. The runner in the sandbox dials the server with a one-time join token and runs the run's agents. When the run
ends, the sandbox and its token Secret are deleted.

| Decision              | Start with                                             | Then                                             |
| --------------------- | ------------------------------------------------------ | ------------------------------------------------ |
| Mode (`--k8s-mode`)   | `pod`: nothing to install but the image                | `agent-sandbox` once the controller is installed |
| Where the server runs | On the node, outside the cluster (fewest moving parts) | The Helm chart in `deploy/helm/krama`            |
| Runtime class         | `gvisor` (check it, step 1)                            | `kata` where there is nested virtualisation      |
| Egress                | Public internet on 443 only, never private ranges      | Named addresses and hosts only                   |

Run the commands on the node (or with its kubeconfig). `kubectl` below is `microk8s kubectl` on mars and `k3s kubectl` on
`oci-k8s-host`; `ctr` is `microk8s ctr` or `k3s ctr`.

## 1. The cluster, and gVisor

```sh
kubectl get nodes -o wide                  # one node Ready; note its INTERNAL-IP (NODE_IP below) and architecture
kubectl get runtimeclass gvisor            # HANDLER runsc
```

The runtime class only names a handler: containerd must know it. On mars the containerd restart is still pending, so do it
first and prove a pod runs under gVisor before anything else:

```sh
# MicroK8s: containerd is part of the snap.      k3s: sudo systemctl restart k3s   (it restarts containerd with it)
sudo snap restart microk8s.daemon-containerd

kubectl run gvisor-check --restart=Never --image=busybox:1.37 --overrides='{"spec":{"runtimeClassName":"gvisor"}}' -- dmesg
kubectl logs gvisor-check                  # gVisor prints its own boot lines ("Starting gVisor..."), not the host kernel's
kubectl delete pod gvisor-check
```

If the pod stays `ContainerCreating` with `no runtime for "runsc" is configured`, the handler is not in containerd's
configuration yet:

- MicroK8s: add a `runsc` runtime (`runtime_type = "io.containerd.runsc.v1"`) to `/var/snap/microk8s/current/args/containerd-template.toml`
  under the CRI runtimes table (the table's name depends on the containerd version in the snap: copy the shape of the
  existing `runc` entry), make sure `runsc` and `containerd-shim-runsc-v1` are in `PATH` for the daemon, then restart as above.
- k3s: put the same entry in `/var/lib/rancher/k3s/agent/etc/containerd/config.toml.tmpl` (a copy of the generated
  `config.toml` plus the runtime) and restart k3s. On arm64 install the arm64 `runsc` build from the gVisor release page.

Do not go on without a passing check: with `KRAMA_K8S_RUNTIME_CLASS=none` sandboxes run on the plain `runc` runtime,
which is not isolated enough for anything but a smoke test.

## 2. The runner image on the node

The node cannot pull `ghcr.io/kramahq/runner` until it is published, so build it where Docker is and import it. From the
repository root (Docker with buildx; `--platform` is the node's architecture: `linux/amd64` for mars, `linux/arm64` for
`oci-k8s-host`; nothing in the build runs target code, so a different build machine is fine):

```sh
node deploy/images/scripts/build-images.mjs --image runner --tag dev --platform linux/amd64 --load
docker save ghcr.io/kramahq/runner:dev -o runner-dev.tar        # keeps the image name inside the archive
scp runner-dev.tar mars:                                        # or any copy you like
```

On the node:

```sh
sudo microk8s ctr -n k8s.io images import runner-dev.tar        # k3s: sudo k3s ctr -n k8s.io images import runner-dev.tar
sudo microk8s ctr -n k8s.io images ls | grep kramahq/runner     # it must list ghcr.io/kramahq/runner:dev
```

The `-n k8s.io` matters: Kubernetes reads images from containerd's `k8s.io` namespace only. Use the name exactly as listed
for `--runner-image`; the adapter's default pull policy is `IfNotPresent`, so an imported image is used and nothing is
pulled. If the OCI archive from `--oci-dir` lists under another name, `ctr -n k8s.io images tag <that> ghcr.io/kramahq/runner:dev`.
(The Server image is the same, if you run the server in the cluster: `--image server`.)

## 3. Start the server with the Kubernetes provisioner

### 3a. On the node, outside the cluster (the first run)

```sh
microk8s config > ~/mars.kubeconfig            # k3s: sudo cat /etc/rancher/k3s/k3s.yaml, with the server address set to the node's
NODE_IP=<the node's INTERNAL-IP>

export KRAMA_SECRET_ANTHROPIC_MAIN=<an Anthropic API key>     # see step 6: held by the server, never put in a pod
export KRAMA_K8S_CONTROL_CIDRS=$NODE_IP/32                    # lets sandboxes reach the server's port, and nothing else local
export KRAMA_K8S_EGRESS_INTERNET_PORTS=443                    # model APIs and git hosts; private ranges stay blocked

node apps/server/dist/main.js --host 0.0.0.0 --allow-remote \
  --provisioner kubernetes --kubeconfig ~/mars.kubeconfig --k8s-mode pod \
  --runner-image ghcr.io/kramahq/runner:dev \
  --runner-control-url ws://$NODE_IP:4747/api/v1/runners/connect \
  --hosted-packs '*'
```

`--allow-remote` is needed because sandboxes connect from the pod network. The control link is plain `ws://` here, so the
join token crosses the node's local network once, in clear: acceptable on a single machine, not elsewhere (use `wss://`
through an ingress for anything else; the runner is told to accept `ws://` only when the URL says `ws://`).

Other options (flag or environment; the full list is in `apps/server/src/agents/hosted-config.ts`):

| Setting                                                                            | Meaning                                                                                                                                   |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `--provisioner` / `KRAMA_PROVISIONER`                                              | `kubernetes`.                                                                                                                             |
| `--kubeconfig` / `KRAMA_K8S_KUBECONFIG`, `KRAMA_K8S_CONTEXT`                       | The cluster. In a pod with no kubeconfig named, the pod's service account is used.                                                        |
| `--k8s-mode` / `KRAMA_K8S_MODE`                                                    | `pod` (default) or `agent-sandbox`.                                                                                                       |
| `KRAMA_K8S_RUNTIME_CLASS`                                                          | `gvisor` (default), `kata`, or `none` (the cluster default runtime: a smoke test only).                                                   |
| `--runner-control-url` / `KRAMA_RUNNER_CONTROL_URL`                                | Where a **pod** reaches this server. Required (a pod cannot use `localhost`).                                                             |
| `KRAMA_K8S_CONTROL_CIDRS`                                                          | Addresses the sandbox network policy allows for the control link. Default: the host in the control URL (resolved if a name).              |
| `KRAMA_K8S_CONTROL_NAMESPACE` + `KRAMA_K8S_CONTROL_LABELS`                         | The server's pods (`k=v,...`), when it runs in this cluster: a policy matches pods, not Services.                                         |
| `KRAMA_K8S_EGRESS`, `KRAMA_K8S_EGRESS_HOSTS`                                       | `203.0.113.0/24@443+22,...` and `api.anthropic.com@443,...`: addresses and hosts sandboxes may reach.                                     |
| `KRAMA_K8S_EGRESS_INTERNET_PORTS`                                                  | Ports open to the public internet (never private ranges, never `169.254.0.0/16`). Empty: nothing.                                         |
| `KRAMA_K8S_WARM_POOL`, `KRAMA_K8S_DEFAULT_CONCURRENT_RUNS`                         | Warm sandboxes kept per organisation (`agent-sandbox` only; default 0); sandboxes an organisation may hold when its quota sets none (10). |
| `KRAMA_K8S_NAMESPACE_PREFIX`, `KRAMA_K8S_OWNER`                                    | Namespaces are `<prefix>-<org>-<hash>`; the owner label keeps two servers on one cluster apart.                                           |
| `KRAMA_K8S_IMAGE_PULL_POLICY`, `KRAMA_K8S_PULL_SECRETS`, `KRAMA_K8S_NODE_SELECTOR` | Pull policy, registry credentials, node pool (`k=v,...`).                                                                                 |
| `KRAMA_SANDBOX_CPUS`, `_MEMORY_MB`, `_PIDS`, `_LIFETIME_SEC`                       | Defaults per sandbox (1 CPU, 2048 MiB, 512, 6 h); ceilings 4, 8192, 2048, 24 h.                                                           |

An organisation's own `concurrentRuns` quota sets how many sandboxes its namespace may hold (its `ResourceQuota`).

With the **cluster-admin kubeconfig** of a single-node test cluster the RBAC below does not matter; the chart (3b) is where it
does. If you use `--kubeconfig` with a limited user, that user needs the rights in "RBAC".

### 3b. In the cluster, with Helm

```sh
helm install krama deploy/helm/krama -n krama-system --create-namespace \
  --set provisioner.runnerImage=ghcr.io/kramahq/runner:dev \
  --set image.repository=ghcr.io/kramahq/server --set image.tag=dev \
  --set provisioner.runnerImagePullPolicy=IfNotPresent --set image.pullPolicy=IfNotPresent \
  --set 'envFromSecrets={krama-keys}'          # a Secret holding KRAMA_SECRET_ANTHROPIC_MAIN
kubectl -n krama-system port-forward svc/krama 4747:4747
```

The sandboxes dial `ws://krama.krama-system.svc:4747/...` and the policy allows exactly the server's pods. The chart has a
`values.yaml` with every option commented. `helm lint deploy/helm/krama --set provisioner.runnerImage=x` passes; it has not
been installed on a cluster.

## 4. Check it works (before any model)

Start a hosted run (step 6) and watch:

```sh
kubectl get ns -l krama.dev/managed=true                    # krama-<org>-<hash>
kubectl -n <that> get resourcequota,limitrange,networkpolicy,pods,secrets
kubectl -n <that> describe pod <pod> | grep -i -E "runtime class|service account|read-only|privilege"
kubectl -n <that> get pod <pod> -o yaml | grep -c "krj1\."     # 0: the join token is not in the pod, its labels or its annotations
```

Expect: a namespace with `pod-security.kubernetes.io/enforce=restricted`, a quota, a limit range and three network policies
(`krama-default-deny`, `krama-allow-dns`, `krama-allow-egress`), one pod `krama-rnr-h-...` with `Runtime Class Name: gvisor`,
and one Secret `krama-join-rnr-h-...` that goes when the run ends. In the server's log: `sandbox rnr_h_... requested for run_...`
then the run's agents start.

| Symptom                                                     | Look at                                                                                                                                                   |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ImagePullBackOff` (the run fails at once with that reason) | Step 2: the name in `ctr images ls` must equal `--runner-image`; pull policy must not be `Always`.                                                        |
| `did not connect ... (Unschedulable: ...)`                  | `kubectl describe pod`: node resources, the `nodeSelector`, the RuntimeClass `scheduling` rules.                                                          |
| `did not connect` with the pod `Running`                    | `kubectl logs <pod>`: the control URL as seen from the pod; the egress rule for it (`describe networkpolicy`). The runner logs `krama-runner: ...` lines. |
| `exceeded quota`                                            | The organisation's `ResourceQuota` (its `concurrentRuns` quota sets the pod count).                                                                       |
| `forbidden` while setting up a namespace                    | RBAC, or the admission policy (below).                                                                                                                    |
| Pods rejected: `violates PodSecurity`                       | The restricted level is enforced; a custom `securityContext` of yours would be the cause.                                                                 |
| Calico or other CNI ignores the policy for the node address | Some CNIs treat the node's own IP as a host endpoint. Put the server on a Service or a pod and use `KRAMA_K8S_CONTROL_NAMESPACE`/`_LABELS`.               |

## 5. agent-sandbox (the pilot)

Pinned to **v1.0.14** (2026-12-10; the v1.0 line gets weekly patches, and some carry "action required" notes: read the
release notes of the version you move to, and do not run two controller versions at once).

```sh
VERSION=v1.0.14
curl -fsSL -o agent-sandbox.yaml https://github.com/kubernetes-sigs/agent-sandbox/releases/download/$VERSION/sandbox-with-extensions.yaml
# Read it before you apply it: it installs CRDs, cluster roles and a controller (registry.k8s.io/agent-sandbox/agent-sandbox-controller:v1.0.14).
kubectl apply -f agent-sandbox.yaml
kubectl -n agent-sandbox-system rollout status deploy/agent-sandbox-controller
kubectl get crd | grep agents.x-k8s.io       # sandboxes, sandboxclaims, sandboxtemplates, sandboxwarmpools (v1beta1)
```

`sandbox-with-extensions.yaml` is the core and the extensions (templates, warm pools, claims) with the controller started
with `--extensions`. Then restart the server with `--k8s-mode agent-sandbox`. What changes for a run:

- **No warm pool** (`KRAMA_K8S_WARM_POOL=0`, the default): the adapter creates a `Sandbox` object of its own (the same pod, the
  join token in a Secret as in pod mode); the controller makes the pod and deletes it at its lifetime.
- **Warm pool** (`KRAMA_K8S_WARM_POOL=2`): each organisation's namespace gets a `SandboxTemplate` and a `SandboxWarmPool` of that
  size; **pools are per organisation and never shared**. A run creates a `SandboxClaim`, the controller hands it a warm pod, and
  the adapter writes the join file into it through the exec stream (no object in the API ever holds the token). The runner in a
  warm pod waits for that file (`KRAMA_JOIN_FILE`); this needs a runner image built from this change.

Try pod mode first, then agent-sandbox without a pool, then the pool.

## 6. Run the demo with API-key agents

Hosted placement refuses an agent whose credential is a subscription login, so give the pack's agents an API key:

1. In each agent's `agent.yaml` (a copy of a pack from `krama-packs`, loaded with `--pack <dir>` or installed in the UI) set
   `authMode: apiKey` and `backend.secrets: { ANTHROPIC_API_KEY: anthropic-main }` (the environment variable the backend reads
   -> a secret reference).
2. Give the server the secret: `KRAMA_SECRET_ANTHROPIC_MAIN=<key>` in its environment (the built-in organisation's store is the
   server's environment until M13.4c). The runner fetches the value from the control plane for that one agent process; it is not in
   any pod specification.
3. Start the server as in step 3 with `--hosted-packs '*'` (or the pack's id), start a run of the pack, and watch step 4.
4. End the run, then check that the sandbox is gone: `kubectl -n <ns> get pods,secrets` is empty. Stop the server in the middle of
   a run and start it again: the leftover pod and Secret are removed at start (matched by the owner label).

## 7. Runs that wait give their sandbox back

A hosted run that has waited for a person longer than a threshold (30 minutes by default) is hibernated: its workspace is
saved and its pod removed, and a new pod is filled from the snapshot when the run carries on. What to know when you run it:

- **Where snapshots are.** Under the server's home, `orgs/<organisation>/snapshots/<run>/`, until the run is back or over.
  Size the server's volume for them (a run's snapshot is at most `maxSnapshotMb`, 2048 by default); they are not encrypted
  by the server, so put the volume on encrypted storage if you need that.
- **Policy.** In the policy file: `"hibernation": { "enabled": true, "afterMinutes": 30, "nonResumable": "keep",
"maxSnapshotMb": 2048, "orgs": { "<org id>": { ... } } }`.
- **Today it changes little by default.** The wrappers keep the link between a conversation and its session in memory, so
  no backend is marked as able to resume in a new process, and with `nonResumable: "keep"` such a run keeps its pod. Set
  `"nonResumable": "restart"` to hibernate anyway: the agents then start afresh when the run is back and are told so, and
  the orchestrator reads the run's state as it does after a server restart.
- **Check it.** Pause a hosted run, wait past the threshold, and `kubectl -n <ns> get pods` is empty while the run's page
  says "Paused to save resources". Resume it: a new pod appears and the workspace is as it was. The run's details show the
  snapshot's size and place.

## RBAC (the Helm chart creates all of this)

The server's identity can create and read namespaces (never change or delete one), and nothing else cluster-wide except
creating one RoleBinding in each namespace it made and binding exactly one ClusterRole, `krama-sandbox-manager`. That role
(pods, pod exec for warm pools, secrets, resource quotas, limit ranges and network policies, and with agent-sandbox the Sandbox,
claim, template and warm-pool objects) holds **only inside the organisation namespaces**. A `ValidatingAdmissionPolicy` (Kubernetes
1.30+) makes the cluster refuse the server any namespace not named `<prefix>-*` with the label `krama.dev/managed=true`, and any
RoleBinding but its own, to its own role, in such a namespace: without it a cluster-wide right to create RoleBindings would
let a compromised server bind itself into `kube-system`. `rbac.scope=cluster` is the simple, broad alternative (one
ClusterRoleBinding; the server can read every Secret): a throwaway cluster only. Sandboxes themselves get no service account token.

## Notes by cluster

**mars (MicroK8s v1.35, x86_64, one node).** `microk8s enable dns` (CoreDNS in `kube-system` with label `k8s-app=kube-dns`, which is
what the DNS policy expects). The default CNI is Calico (supports NetworkPolicy; check `microk8s kubectl get pods -n kube-system`);
if you disabled it, policies are silently ignored. `microk8s enable hostpath-storage` for the chart's PVC. Images: `microk8s ctr -n k8s.io`.
The kubeconfig from `microk8s config` points at the node's address. `microk8s kubectl` is the client.

**oci-k8s-host (k3s, arm64).** k3s ships Flannel, whose policy controller (kube-router) enforces NetworkPolicy by default unless
k3s was started with `--disable-network-policy`: check `k3s kubectl get pods -A`. CoreDNS is in `kube-system` with `k8s-app=kube-dns`.
The runner image must be the `linux/arm64` build (the wrappers' native binaries differ); the agent-sandbox controller image is
multi-arch. Install `runsc` for arm64 and register it in the containerd template (step 1). Images: `k3s ctr -n k8s.io images import`.
Its kubeconfig (`/etc/rancher/k3s/k3s.yaml`) names `127.0.0.1`: change it to the node address if used off the node.

## Risks to keep in mind

- **agent-sandbox moves.** The adapter was written against the v1.0.14 CRDs (`agents.x-k8s.io/v1beta1`, `extensions.agents.x-k8s.io/v1beta1`;
  a claim names a warm pool, a Sandbox carries `shutdownTime`/`shutdownPolicy`/`service`), and the API versions are options (`sandboxApi`,
  `extensionsApi`) for the day they change. `pod` mode is the fallback and needs none of it.
- **gVisor and the CLIs.** The provider CLIs (Claude Code, Codex) have not been shown to run under `runsc` yet. If a run fails inside the
  sandbox (not before it connects), try `KRAMA_K8S_RUNTIME_CLASS=none` once to separate gVisor from everything else, then go back.
  gVisor's default network and file-system modes are slower; a known cost.
- **Tests did not touch a cluster.** Run the real-cluster test once: `KRAMA_SLOW_TESTS=1 KRAMA_TEST_KUBECONFIG=~/mars.kubeconfig
KRAMA_TEST_K8S_RUNTIME_CLASS=gvisor pnpm -F @kramahq/provisioner-kubernetes test` (it makes and removes a namespace of its own).
- **Egress by host name.** A network policy knows addresses, so `KRAMA_K8S_EGRESS_HOSTS` is resolved when a namespace is set up and
  every ten minutes; a provider that rotates addresses fast needs `KRAMA_K8S_EGRESS_INTERNET_PORTS` instead.
