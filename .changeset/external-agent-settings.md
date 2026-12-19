---
'@kramahq/server': minor
---

External agents can be configured in a running server (issue #29). The policy file's new `externalAgents` section sets,
per agent origin, how Krama authenticates (a bearer token or OAuth 2.0 client credentials) and which TLS material it
presents or trusts (mutual TLS, a private CA), and for every external agent the proxy and which signed agent cards are
trusted (`keys`, `requireSigned`, `allowJku`). Every credential is a secret name resolved at start through the secret
resolver (`KRAMA_SECRET_<NAME>`, then the built-in organisation's secrets) and masked from then on; a name that is not
set stops the start. See docs/external-agents.md.
