---
'@kramahq/gateway': minor
'@kramahq/agent-runtime': minor
'@kramahq/engine': minor
'@kramahq/contract': minor
---

Agents can ask a person. A permission prompt or question raised by a wrapper (`interactions.mode: ask`) becomes a Decision in the inbox when Krama calls the agent itself; the answer is sent back as a structured reply and the step continues. A request that nobody answers is declined shortly before the wrapper's own time limit. In native delegation the calling agent receives the request and may answer it or pass it to a person.

Wrapper baselines move to a2a-claude 1.2, a2a-codex 2.2, a2a-copilot 3.1, a2a-opencode 2.2 and a2a-antigravity 1.2. Usage is read from the wrapper usage extension; money cost is recorded only when the backend reports it, and a2a-copilot's premium requests are recorded as credits. A failed task carries the wrapper's failure code and whether a retry may help.
