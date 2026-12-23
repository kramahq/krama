---
'kramahq': patch
'@kramahq/runner-cli': patch
---

The web app says "Your machine" instead of "Your laptop", because a machine you connect may be a server. `krama serve --help` shows the values `--delegation-proxy` takes (`on` or `off`), and the example in a new `runner.yaml` names a backend that exists.
