---
'@kramahq/contract': minor
'@kramahq/agent-runtime': minor
'@kramahq/pack': minor
'@kramahq/orchestrator-mcp': patch
---

Backend descriptors declare how a backend authenticates (`auth`: `apiKey`, `cloudCredential`, `subscriptionLogin`, the variables each needs, and which one a local login provides by default). Built-in descriptors for claude, codex, copilot, opencode and antigravity carry them; modes not yet confirmed against the wrapper are marked so. An agent definition and a pack agent may state `authMode`; when absent, the backend's own local login is meant.
