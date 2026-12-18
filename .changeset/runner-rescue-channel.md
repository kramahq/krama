---
'@kramahq/runner-protocol': minor
'@kramahq/runner-link': minor
'@kramahq/runner-ws': minor
'@kramahq/runner-hub': minor
'@kramahq/runner-core': minor
'@kramahq/runner-cli': minor
'@kramahq/contract': minor
'@kramahq/server': minor
---

A runner whose WebSocket is blocked can say so (feature `rescue`). After three failed attempts it polls `POST /api/v1/runners/rescue` over HTTPS, authenticated like the connection request and through the same proxy, saying why the WebSocket fails (`ws_refused`, `ws_timeout`, `ws_closed`, `tls_failed`, `proxy_error`, `unknown`). The hub holds the poll for up to 50 seconds and answers one directive: `retry`, `retry_at` (another address of the same service, used only if the runner accepts its origin), `wait`, `update` (a version, through the runner's own update flow), `stop` or `none`. The poll carries no frame, no address and no credential in its body. While a runner polls, the runner list shows it as reaching Krama through the fallback (`fallback` on a runner, with the reason and a hint for a person), and the hub tells it to connect at once when it has work for it. Runners and servers without the feature are unaffected.
