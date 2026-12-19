# How integration calls leave the server

Krama calls two kinds of service on an organisation's behalf: **identity providers** (OpenID Connect Discovery, JWKS,
token and UserInfo) and **secret managers** (an organisation's Vault). Both are named by an organisation administrator,
so every such call goes through an address guard (`apps/server/src/identity/egress.ts`): no private, loopback,
link-local, multicast, reserved or cloud-metadata address, checked for literal addresses and for every address a name
resolves to when the socket connects, no redirects, a size cap. Loopback is allowed only when the server itself runs
on loopback.

Two operator settings widen that guard. Both are off by default, both are the operator's alone (the policy file or
the environment, never the API), and neither applies to agents: calls to agents go through the gateway's own guard
(ADR-0029), which these settings do not touch.

## Outbound proxy (issue #92)

```json
{
  "integrations": {
    "proxy": { "url": "http://proxy.corp.example:3128", "noProxy": "login.corp.example" }
  }
}
```

- `none` (default): straight to the provider, with the full connect-time check.
- `env`: `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` (either case).
- `{ url, noProxy }`: that proxy, and the hosts it does not apply to.
- Environment: `KRAMA_INTEGRATIONS_PROXY` (`none`, `env` or a URL), `KRAMA_INTEGRATIONS_NO_PROXY`.

Through a proxy the connect-time address check cannot run (the socket goes to the proxy, which resolves the name), so
**the proxy is the control point**: give it the egress rules your network needs. Krama still refuses a literal refused
address before anything leaves, still never follows a redirect, and reaches a `noProxy` destination directly with the
full check. A password in the proxy URL is never written to a message or the start-up output.

## Private-network allow-list (issue #115)

```json
{
  "integrations": {
    "privateNetwork": {
      "secrets": ["vault.corp.example"],
      "identity": ["*.idp.corp.example", "10.20.0.0/16"]
    }
  }
}
```

Each integration has its own list (`identity`, `secrets`). An entry is a host name, a `*.domain` wildcard (names under
the domain, not the domain itself), an address, or a network (`/8` or narrower for IPv4, `/16` or narrower for IPv6).
A call may then reach a **private, loopback or link-local** address when its host name, or the address itself, is
listed. A metadata address (`169.254.169.254`, `fd00:ec2::254`, ...) is never opened, nor multicast or reserved ones.
Environment: `KRAMA_IDENTITY_PRIVATE_HOSTS`, `KRAMA_SECRETS_PRIVATE_HOSTS` (comma-separated). A bad entry stops the
server at start-up.

What an operator should know:

- **Prefer host names to networks.** A network entry lets any organisation administrator point that integration at any
  address in it. On a deployment shared by several organisations, list the exact hosts.
- **It is visible.** The start-up output names every list and the proxy host. When an organisation's Vault settings
  change and the address is on the list (by name or literal address), the `secret.settings.updated` record on the
  control chain says `privateNetwork: true`.
- Vault addresses must still be `https` (plain `http` only on loopback).

## Left for later

- Vault authentication beyond a token (AppRole, Kubernetes service accounts): issue #115.
- Rotating the deployment identity key that per-organisation secret keys derive from: issue #90.
