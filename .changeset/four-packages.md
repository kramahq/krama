---
'kramahq': minor
'@kramahq/runner-cli': minor
---

Krama is published as four packages: `kramahq` (the command line, with the server, the engine and the web app inside), `@kramahq/sdk`, `@kramahq/contract` and `@kramahq/runner-cli`. The other workspace packages are private: their code is bundled into `kramahq` and `@kramahq/runner-cli`, which now list only third-party packages and the other published Krama packages as dependencies. `kramahq` installs only the `krama` and `kramahq` commands; it no longer exports a library (use `@kramahq/sdk` to talk to a server).
