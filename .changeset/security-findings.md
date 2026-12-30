---
'kramahq': patch
'@kramahq/contract': patch
'@kramahq/sdk': patch
---

What a person allowed is now exactly what a pack may do. An update that keeps the name of an MCP server but changes its command, arguments, variables or address asks again. The same goes for a changed host, setting or memory access. Packs you already have are not asked about again until an update changes something.

The install review shows the host an external agent's calls really go to, when the pack names an endpoint of its own, and the arguments an MCP server is started with.

`externalHosts` (`KRAMA_EXTERNAL_HOSTS`, `--external-hosts`) is now enforced. When it is set, a pack with an external agent on another host cannot be installed, and a run with one does not start. Entries are `host`, `host:port` or `*.domain`; anything else stops the server from starting. `externalAgents.cards.requireSigned` is enforced too: a run does not start when an external agent's card is not signed by a trusted key.

The control audit now records role changes, people added or removed at sign-in, changes to identity providers, and every export of a transcript or of the audit itself.

`krama audit verify` no longer passes a transcript that has no seal, because one that was cut short looks the same as one exported while the run was going. Use `--allow-unsealed` for those, and for runs that ended on a version before 0.2.0, which wrote no seals. The result and `POST /audit/verify` say it in a new field, `complete`.

A lead agent can no longer ask for an approval that approves itself when its deadline passes. The server no longer keeps run tokens in memory to mask them.
