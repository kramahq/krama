# @kramahq/runner-ws

## 0.1.0

### Minor Changes

- cc5a6a9: A runner whose WebSocket is blocked can say so (feature `rescue`). After three failed attempts it polls `POST /api/v1/runners/rescue` over HTTPS, authenticated like the connection request and through the same proxy, saying why the WebSocket fails (`ws_refused`, `ws_timeout`, `ws_closed`, `tls_failed`, `proxy_error`, `unknown`). The hub holds the poll for up to 50 seconds and answers one directive: `retry`, `retry_at` (another address of the same service, used only if the runner accepts its origin), `wait`, `update` (a version, through the runner's own update flow), `stop` or `none`. The poll carries no frame, no address and no credential in its body. While a runner polls, the runner list shows it as reaching Krama through the fallback (`fallback` on a runner, with the reason and a hint for a person), and the hub tells it to connect at once when it has work for it. Runners and servers without the feature are unaffected.
- f4ed4cf: Add `@kramahq/runner-ws`: the runner link over a WebSocket. `webSocketConnector` is the runner's outbound `Connector`; it goes through HTTP CONNECT proxies read from `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY` and `NO_PROXY`, trusts extra certificate authorities given as `ca`, `caFile` or `NODE_EXTRA_CA_CERTS` (certificates are always checked), keeps the connection alive with pings, and rejects with an error that says why (status, whether to retry). `webSocketTransport` adapts an open `ws` socket to the link's `Transport` for the control plane.

### Patch Changes

- Updated dependencies [8e93198]
- Updated dependencies [71e53d2]
- Updated dependencies [777e088]
- Updated dependencies [8387cff]
- Updated dependencies [14246f0]
- Updated dependencies [275884c]
- Updated dependencies [c9728c7]
- Updated dependencies [37f313a]
- Updated dependencies [97cec89]
- Updated dependencies [e8a572d]
- Updated dependencies [26a3d2e]
- Updated dependencies [1158b60]
- Updated dependencies [cc5a6a9]
- Updated dependencies [018eb5d]
- Updated dependencies [64fbe51]
- Updated dependencies [c260312]
- Updated dependencies [38161a6]
  - @kramahq/runner-protocol@0.1.0
  - @kramahq/runner-link@0.1.0
