---
'kramahq': patch
'@kramahq/runner-cli': patch
---

An agent on a connected machine or in a sandbox now starts with its instruction and skill files. Before, `memory.instructions` and `memory.skills` named files on the server's disk, so an agent on another machine worked without them and nothing said so. The files now travel with the agent, and only from inside the folder the agent comes from. On a person's machine a changed instruction asks for approval again, and a new version of a pack that leaves an agent as it was does not.

Before you approve an agent, `krama runner` now says how many files it brings, whether scripts are among them, and whether you approved an agent of that name before.

An agent whose files are missing no longer starts, and the message names the file. **Update connected machines and the sandbox image with the server.** An agent with instruction or skill files does not start on an older runner. On a connected machine, run `npm i -g kramahq@latest` (or `@kramahq/runner-cli@latest` if you installed that) and restart the runner. For hosted sandboxes, set `KRAMA_RUNNER_IMAGE` to the image of this version.

The folder of a pack or agent taken from git must be inside its repository.
