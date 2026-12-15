# ee/

Enterprise features of Krama (ADR-0037). The code here is source-available under its own licence, separate from the Apache-2.0 licence of the rest of the repository. See `LICENSE` in this directory.

Nothing lives here yet.

## How it is used

Each feature is enabled per organisation by an entitlement. Without the entitlement the feature is off and the open-core product behaves as before.

## Dependency rule

Code under `ee/` may import `packages/` only. It never imports `apps/`, `runner/` or `protocol/` directly, and nothing in `packages/` imports `ee/`. Only `apps/server` wires `ee/` into the running system. This is enforced by `pnpm lint:deps`.
