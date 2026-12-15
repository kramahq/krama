---
'@kramahq/orchestrator-mcp': minor
---

Every agent Krama starts now receives one Krama guide after its own persona: how the shared workspace works, how to hand work back, when to ask a person, and, for orchestrators, how runs, sleeping, schedules and the Krama tools work. The guide is built from sections chosen by the agent's role and abilities, and its tool list comes from the tool definitions. Krama's own MCP servers and the sub-agent bridge are pre-approved for the agent, so a Claude orchestrator can call them without a prompt. The caller's identity is taken from the signed token when it is present.
