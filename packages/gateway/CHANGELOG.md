# @kramahq/gateway

## 0.4.0

### Minor Changes

- c4f0b0e: Agents can ask a person. A permission prompt or question raised by a wrapper (`interactions.mode: ask`) becomes a Decision in the inbox when Krama calls the agent itself; the answer is sent back as a structured reply and the step continues. A request that nobody answers is declined shortly before the wrapper's own time limit. In native delegation the calling agent receives the request and may answer it or pass it to a person.

  Wrapper baselines move to a2a-claude 1.2, a2a-codex 2.2, a2a-copilot 3.1, a2a-opencode 2.2 and a2a-antigravity 1.2. Usage is read from the wrapper usage extension; money cost is recorded only when the backend reports it, and a2a-copilot's premium requests are recorded as credits. A failed task carries the wrapper's failure code and whether a retry may help.

- 032f6e1: `A2AGateway` takes `transportFor`, the way to reach an agent that runs under a runner (ADR-0035): requests to such an agent go over the runner link instead of a direct connection. Everything else is unchanged for it: the egress checks of the safe fetch (no redirects, the size cap, credentials only for their origin), the codec and the transcript tap.
- 275884c: A runner that goes away is a normal state, not an error. The engine knows when a runner is connected, disconnected or reset; the steps of its agents show `waiting_on_runner` instead of failing and carry on when it is back (a task is followed or read, never sent again). Each organisation sets a grace period (15 minutes by default, 2 hours for a runner that takes unattended runs); past it the run is paused with the reason, the owner is notified, and a person resumes it once the runner is back. Lease renewals answer from where each run was placed and are released only when the run ends or moves.

  The run page says it plainly ("Your laptop is offline", "Paused: your laptop was away for more than 15 minutes") and keeps the runner id, last seen, session and lease state and grace settings under the run's details.

- 091d128: Split `@kramahq/agents` in two (ADR-0037). `@kramahq/gateway` holds the A2A gateway the server uses to talk to agents: codec, egress policy, card trust, auth and interactions. `@kramahq/agent-runtime` holds what starts and supervises wrapper agents on one machine: the process manager, port allocator, process ledger and orphan reaping, process-tree stop, workspaces, direct launch on Windows, the config builder, backend descriptors and their registry, `krama doctor` checks and the backend scaffold. The agent runtime imports nothing of the control plane, so every runner can use it; it has its own types for agents, spawn requests and backend descriptors, and the server adapts it to the engine's `AgentRuntime` port. Behaviour does not change. `@kramahq/agents` is no longer published; import from the two new packages instead.

### Patch Changes

- 4fc4a54: A long A2A task that stays quiet for more than five minutes is no longer cut by the HTTP client's default body timeout. The runner's loopback client to its agents and the gateway's client to agents it reaches directly set `bodyTimeout: 0` and an explicit `headersTimeout`; a hung agent is found by the gateway's inactivity timer, the step's deadline and the agent's status.
- Updated dependencies [deeaf88]
- Updated dependencies [a208a77]
- Updated dependencies [7893e8a]
- Updated dependencies [c4f0b0e]
- Updated dependencies [86756d9]
- Updated dependencies [656092b]
- Updated dependencies [596c5b5]
- Updated dependencies [981a26e]
- Updated dependencies [7c4940c]
- Updated dependencies [662779e]
- Updated dependencies [8e93198]
- Updated dependencies [117e152]
- Updated dependencies [76335ae]
- Updated dependencies [b7d6592]
- Updated dependencies [71e53d2]
- Updated dependencies [f8cfbe0]
- Updated dependencies [f8cfbe0]
- Updated dependencies [4622f7a]
- Updated dependencies [596c5b5]
- Updated dependencies [9b598bb]
- Updated dependencies [ecf2221]
- Updated dependencies [485e3c1]
- Updated dependencies [96f3213]
- Updated dependencies [734d110]
- Updated dependencies [844def6]
- Updated dependencies [44d5f87]
- Updated dependencies [8387cff]
- Updated dependencies [22de121]
- Updated dependencies [1a8e70a]
- Updated dependencies [d26503f]
- Updated dependencies [b44bc05]
- Updated dependencies [270dfdd]
- Updated dependencies [d1d4a12]
- Updated dependencies [9769346]
- Updated dependencies [c9728c7]
- Updated dependencies [275884c]
- Updated dependencies [ae06553]
- Updated dependencies [cc5a6a9]
- Updated dependencies [78d4dc7]
- Updated dependencies [68bcd4c]
- Updated dependencies [1dec7e7]
- Updated dependencies [84aec31]
- Updated dependencies [ba6b185]
- Updated dependencies [3606ebe]
- Updated dependencies [5788999]
- Updated dependencies [0ecb857]
- Updated dependencies [2a40006]
- Updated dependencies [c4f0b0e]
- Updated dependencies [b73ec05]
- Updated dependencies [c260312]
  - @kramahq/contract@0.4.0
  - @kramahq/engine@0.5.0
