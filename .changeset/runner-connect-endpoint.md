---
'@kramahq/server': minor
---

Add `GET /api/v1/runners/connect`, upgraded to a WebSocket, so a runner on another machine or process can connect to the control plane. It is development only until runner identity arrives (ADR-0038): it does not exist unless the server starts with `--dev-runner-connect` (or `KRAMA_DEV_RUNNER_CONNECT=1`), it accepts only an admin bearer token of the caller's organisation (never a cookie or a token in the address), treats the runner as kind `client` and takes its id from `X-Krama-Runner-Id`. It refuses browser origins, limits messages to 1 MiB plus headroom, allows two sockets per runner and 256 in all, pings every 20 s and cuts a silent socket after 60 s. With the flag, agents start on a connected client runner in preference to the in-process one.
