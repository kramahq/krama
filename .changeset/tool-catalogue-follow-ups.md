---
'@kramahq/contract': minor
'@kramahq/sdk': minor
'@kramahq/engine': minor
'@kramahq/server': minor
'@kramahq/ui': minor
'@kramahq/mock': minor
---

Tool catalogue follow-ups (#145). `POST /tools/{id}/render` takes an optional `os`: for an agent on Windows, a tool started through a command shim (`npx`, `npm`, `pnpm`, `yarn`) is written as `cmd /c npx ...` in every backend's shape; the tool page has a "Windows machine" choice for it. The mock API serves the tool routes with sample tools, so the Tools pages work under `pnpm dev:ui`. On a touch screen the shared back link and the options of a segmented control are 44 px tall.
