---
'@kramahq/runner-protocol': minor
'@kramahq/runner-link': minor
'@kramahq/runner-core': minor
'@kramahq/runner-hub': minor
'@kramahq/engine': minor
'@kramahq/server': minor
---

Agents on different runners can call each other directly (native delegation across placements). An orchestrator in a hosted sandbox can call coding agents on a person's machine: the caller's runner gives it a loopback address for the other agent, and the control plane relays the call to the runner that holds it.

- **Protocol:** a new feature, `relay.agent`. A runner may open a stream to an agent of the same run (`target: { kind: 'agent' }`, bound to the calling agent), and a spawn may mark a peer `relay`. The control plane relays only between agents of one run and one organisation that the caller's spawn named as peers. Only the calling agent's runner needs the feature; an older runner can still be called.
- **Never sent twice:** a relayed send keeps the rule of ADR-0030 across both links. After a reset on either side the calling agent is told the outcome is uncertain and reads the task instead of sending again.
- **Transcript:** a relayed call is recorded once in the run's transcript, with the calling and the called agent, their runners and the organisation.
- **Placement:** agents that call each other still share a runner when one can take them all. When none can, they are placed apart and the placement reasons say which calls are relayed; if the caller's runner is too old to ask for the relay, the run is refused as before and the message names the runner to update.
- **When a runner is away:** a call to an agent whose runner is not connected is refused undelivered, with how long the run still waits for that runner.
