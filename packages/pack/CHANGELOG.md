# @kramahq/pack

## 0.2.0

### Minor Changes

- 7c4940c: Backend descriptors declare how a backend authenticates (`auth`: `apiKey`, `cloudCredential`, `subscriptionLogin`, the variables each needs, and which one a local login provides by default). Built-in descriptors for claude, codex, copilot, opencode and antigravity carry them; modes not yet confirmed against the wrapper are marked so. An agent definition and a pack agent may state `authMode`; when absent, the backend's own local login is meant.
- b7d6592: Install reusable wrapper-config agents from Git through a reviewed preview and consent. Add the agent-definition lifecycle API and SDK operations, shared standalone config validation, and original-config launch support for installed definitions. Updates and rollback preserve pinned versions and refuse changes while active runs may use an agent.
- 46614be: Agents start where their run's placement decided. A pack may state `placement` in `krama-pack.yaml` (`default`, `orchestrator`, per agent id); creating a run decides each agent's place, records it on the run with the reason, and refuses a run that cannot be placed with a plain explanation. The runtime's `place` follows the recorded decision (the run's own sandbox for hosted agents; a run whose runner is away is placed again only while nothing of it has started). `--hosted-packs` and the development `preferClientRunner` are deprecated aliases for a server-wide `hosted` default and the `preferClient` policy. New `--hosted-auto` (`KRAMA_HOSTED_AUTO`) lets automatic placement host agents that have an organisation credential.

### Patch Changes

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

## 0.1.0

### Minor Changes

- 90f521c: Install packs from git. The pack package turns a loaded pack into the catalogue entry (`toPack`), lists what it asks a person to allow (`permissionSurface`: MCP servers, hosts, secrets, scripts, loosened sandboxes, memory) and what an update would change (`diffLoads`). `Sources` can look at a source without pinning it (`peek`), load an exact commit (`at`), and snapshot and restore pins. The server gets a pack manager: preview, install against the previewed digest, update with a diff, rollback that puts every pinned agent back, enable, disable and uninstall, kept in a registry that survives a restart.
- 99fbfb3: Load and validate a pack. `loadPackDir` and `loadPackText` read `krama-pack.yaml` (an orchestrator and a catalogue of agents from `git`, `config` or `external` sources), check it with a path on every problem (unknown ids, cycles, an external orchestrator, secrets written into a config, unbound `${VAR}`, a referenced agent that advertises no skill, a disallowed backend, missing instructions and skill files) and return the resolved agents and a digest. Backend knowledge, the provider-config check and git fetching are passed in, so the package imports only the contract and the engine.

### Patch Changes

- Updated dependencies [720b872]
- Updated dependencies [25ea47f]
- Updated dependencies [c66ef1d]
- Updated dependencies [1a4d17f]
- Updated dependencies [5591c50]
- Updated dependencies [3784a7b]
- Updated dependencies [4bf5632]
- Updated dependencies [3ffd71b]
  - @kramahq/contract@0.3.0
  - @kramahq/engine@0.4.0
