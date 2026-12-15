---
'kramahq': minor
'@kramahq/server': minor
---

Add the command line: `krama serve` starts the server (`--pack` loads a pack folder, `--database-url` uses Postgres, `--recovery` chooses what happens to interrupted runs), and `status`, `packs`, `run`, `runs`, `runs show`, `stop`, `pause`, `resume`, `inbox`, `decide` and `pack validate` work against a running server. The package installs both `krama` and `kramahq`. The server package is now published so that the command line can install it.
