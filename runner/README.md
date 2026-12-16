# runner/

The runner side of Krama (ADR-0037). It will hold:

- the runner core, which keeps the connection to the control plane and enforces the protocol,
- the agent runtime, which starts and supervises agent processes from bundles,
- the runner CLI,
- the launcher, and
- the install scripts.

Today it holds:

- `agent-runtime` (`@kramahq/agent-runtime`): starts and supervises wrapper agents on one machine (process manager, ports, ledger and orphan reaping, process-tree stop, workspaces, config builder, backend descriptors, doctor checks). It has its own types; `apps/server` adapts it to the engine's `AgentRuntime` port.
- `runner-core` (`@kramahq/runner-core`): runs agents for runs through the agent runtime and stands between them and the control plane. It gives each agent loopback stand-ins for the MCP endpoint, the event sink and artifacts, forwards what they receive through an `Upstream` (the runner link, or the server in the same process), keeps events in a bounded spool while the control plane is unreachable, passes every outgoing frame through one `publish` function, replaces `krama-standin://` references in a spawn with loopback addresses, and checks the local policy (backends, workspace folders). An agent's peer that runs on another runner gets a loopback stand-in too (`PeerStandIn`): what the agent sends there goes to the control plane as a stream to that agent, which the control plane relays (the `relay.agent` feature), and the peer's card is served with the stand-in's address in it. It also holds the machine's own say (ADR-0035): the policy file `runner.yaml` (`PolicyStore`, `defaultPolicy`; a documented template in `POLICY_TEMPLATE`) and the consent store of approved bundle digests (`ConsentStore`), joined for the `krama runner` commands in `LocalTrust` (read and write the policy, list pending requests, approve or deny by short code or digest, `summary('plain' | 'full')`). A `LinkedRunner` given both (`local`) holds a spawn for a digest nobody approved on the machine and answers `consent_required` with a code and what the bundle asks for; nothing on the runner link reads or changes either file.
  A hosted runner also saves a run and puts it back (`RunSnapshots`, the `run.snapshot` feature): the run's workspaces and the session folders its backend descriptors list (`sessionState.paths`) become parts the control plane reads and keeps, so a run that waits a long time for a person can give its sandbox back and carry on in a new one. The design is in `packages/engine/HIBERNATION.md`.
- `runner-cli` (`@kramahq/runner-cli`): **development only** until M13.3e. `krama-runner connect --dev --server <url>` runs a runner on this machine, connected to a server started with `--dev-runner-connect` over a WebSocket (through the proxy and CA settings of the environment) with an admin token. It has no sign-in, device key or local policy yet.
- `runner-identity` (`@kramahq/runner-identity`): how a runner proves who it is (ADR-0038). Generates an Ed25519 device key and keeps it through a `KeyStore` (a file with owner-only permissions; the OS keychains come with the CLI), attaches the machine through the browser (loopback redirect, RFC 8252), a device code (RFC 8628) or a one-time enrolment token, registers its public key, then authenticates with `private_key_jwt` and receives short-lived access tokens bound to the key with DPoP. It prints nothing and opens no browser by itself: the CLI passes the callbacks (`openUrl`, `onUserCode`).
- `runner-container` (`@kramahq/runner-container`): the runner as a container's main program. It reads the control plane's address and a one-time join token from its environment, starts a `hosted` `LinkedRunner` and stops its agents on `SIGTERM`. The connector is injected; the image is built from `deploy/images/runner/`.

## Dependency rule

Code under `runner/` may import only `protocol/` (today `@kramahq/runner-protocol`). It never imports `packages/`, `ee/` or `apps/`, so a runner can be built, shipped and installed without the control plane. This is enforced by `pnpm lint:deps`.
