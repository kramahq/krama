---
'kramahq': minor
'@kramahq/runner-cli': minor
---

Add `@kramahq/runner-ws`: the runner link over a WebSocket. `webSocketConnector` is the runner's outbound `Connector`; it goes through HTTP CONNECT proxies read from `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY` and `NO_PROXY`, trusts extra certificate authorities given as `ca`, `caFile` or `NODE_EXTRA_CA_CERTS` (certificates are always checked), keeps the connection alive with pings, and rejects with an error that says why (status, whether to retry). `webSocketTransport` adapts an open `ws` socket to the link's `Transport` for the control plane.
