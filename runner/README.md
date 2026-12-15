# runner/

The runner side of Krama (ADR-0037). It will hold:

- the runner core, which keeps the connection to the control plane and enforces the protocol,
- the agent runtime, which starts and supervises agent processes from bundles,
- the runner CLI,
- the launcher, and
- the install scripts.

Nothing lives here yet. Task M13.2c moves `packages/agents` and later tasks add the rest.

## Dependency rule

Code under `runner/` may import only `protocol/` (today `@kramahq/runner-protocol`). It never imports `packages/`, `ee/` or `apps/`, so a runner can be built, shipped and installed without the control plane. This is enforced by `pnpm lint:deps`.
