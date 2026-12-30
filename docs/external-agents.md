# Reaching agents Krama did not start

Issue #29. The A2A gateway can do several things for an external agent (an agent reached by its card URL):

- authenticate to it, with OAuth 2.0 client credentials or a fixed bearer token
- present a client certificate, or trust a private CA (mutual TLS)
- go through a proxy
- verify a signed agent card

Until now these were options of `A2AGateway` only, and a running server could not set them. They are now an operator
setting, in the policy file's `externalAgents` section.

```json
{
  "externalAgents": {
    "proxy": { "url": "http://proxy.corp.example:3128", "noProxy": "internal.example" },
    "cards": {
      "requireSigned": true,
      "keys": { "signer-2026": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…" } }
    },
    "origins": {
      "https://agent.example.com": {
        "auth": { "type": "bearer", "secret": "PARTNER_AGENT_TOKEN" }
      },
      "https://agent.corp.example:8443": {
        "auth": {
          "type": "oauth2_client_credentials",
          "tokenUrl": "https://login.corp.example/oauth2/token",
          "clientId": "krama",
          "secret": "CORP_AGENT_CLIENT_SECRET",
          "scope": "a2a"
        },
        "tls": { "cert": "CORP_CLIENT_CERT", "key": "CORP_CLIENT_KEY", "ca": "CORP_CA" }
      }
    }
  }
}
```

- **`origins`**: keyed by the agent's origin (`https://host[:port]`, no path). `auth` and the token endpoint are used
  for that origin only. `tls` items are PEM text.
- **Credentials are names, never values.** Each `secret`, `cert`, `key`, `passphrase` and `ca` names a secret. The
  server resolves it once at start through its secret resolver: `KRAMA_SECRET_<NAME>` from the environment, then the
  built-in organisation's secret store. A named secret that is not set stops the start (`ExternalAgentsError`, exit
  code 2), so an agent is never called without the credential it was meant to get.
- Resolved values are masked from then on in the transcript and the audit record, and removed from gateway error
  text. They never appear in events. The start-up output says which origins have which kind of credential, never the
  values.
- **`proxy`**: `env` (the default: `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`), `none`, or `{ url, noProxy }`. Through a
  proxy the connect-time address check cannot run, so the proxy is the control point. `none` keeps the full check.
- **`cards`**: the public keys (JWKs by `kid`) that may sign a card, `requireSigned` (refuse an unsigned or
  unverifiable card), and `allowJku` (also accept a key fetched from the signature's `jku`; off by default).

## Which hosts (`externalHosts`)

`externalHosts` in the policy file, `KRAMA_EXTERNAL_HOSTS` or `--external-hosts` lists the hosts external agents may be
at: `host`, `host:port` or `*.domain`. An agent anywhere else is an error in the install preview, and a run that has one
does not start. Both addresses count: the card's, and `endpointUrlOverride`, which is where the calls go when a pack
names one. This machine itself is always allowed.

Without the setting there is no list: a person allows each host when they install the pack. An empty list allows none.

## Signed cards

An external agent is called by the agent that delegates to it, not by the gateway. So with `requireSigned` the server
reads and checks the card itself before a run is given the agent's address, and refuses the run when the card is
unsigned, not signed by a trusted key, or cannot be read. The card must be at `/.well-known/agent-card.json`. The calling
agent reads the card again, so this proves who runs the agent when the run starts, not what it answers later.

Limits, as before:

- Signed cards are checked on the v1 card only.
- OAuth supports the client-credentials grant only.
- Agents Krama started itself are always reached directly; none of these settings applies to them.
- Settings and secrets are read at start, so a changed secret needs a restart.

## Left for later

- Showing each agent's card signature status (`verified`, `unsigned`, `unverified`) in the roster. The gateway already
  reports it (`A2AGateway.inspect`). Showing it needs a contract field, the API that reads it, and the roster UI.
- Settings through the API, per organisation. These settings are deployment-wide, for the operator.
