---
'@kramahq/contract': minor
'@kramahq/sdk': minor
'@kramahq/engine': minor
'@kramahq/artifacts-fs': minor
'@kramahq/orchestrator-mcp': minor
'@kramahq/server': minor
'kramahq': minor
---

A run can now take files. Upload one with `POST /artifacts` (the file is the request body, streamed to the artifact store), pass its id in `input.attachments`, and every agent of the run finds it under `inputs/` in the shared workspace or fetches it with the new `attachments_list` and `attachment_url` tools. `krama run <pack> --attach <file>` uploads and attaches in one step, the server takes `--max-upload-mb`, `--max-attachments-mb` and `--attachments workspace|reference|both`, and served files are now sandboxed so an uploaded HTML or SVG file can never run in the app's origin.
