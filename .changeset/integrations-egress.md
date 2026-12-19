---
'@kramahq/server': minor
---

Calls to identity providers and secret managers can go through an outbound proxy, and can reach named private hosts.
The policy file's new `integrations` section (or `KRAMA_INTEGRATIONS_PROXY`, `KRAMA_INTEGRATIONS_NO_PROXY`,
`KRAMA_IDENTITY_PRIVATE_HOSTS`, `KRAMA_SECRETS_PRIVATE_HOSTS`) sets a proxy (`none` by default, `env`, or a URL with
`noProxy`; the proxy is then the control point) and, per integration, a private-network allow-list of host names,
`*.domain` wildcards, addresses or networks. A listed host may resolve to a private, loopback or link-local address;
a metadata address is never opened, and agents are never affected. The start-up output names both, and a Vault
setting on the list is marked `privateNetwork: true` on the control chain. See docs/integrations-egress.md.
