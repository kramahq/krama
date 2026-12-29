---
'kramahq': patch
'@kramahq/contract': patch
'@kramahq/sdk': patch
---

A tool you add to an agent now works. On Claude and Codex every call to one was refused, with nobody asked and nothing said, although the key was right and the run ended as completed.

- For Claude you choose whether the tool may be used without asking, or asks a person each time. Codex cannot ask, so it uses the tool without asking, and the form says so. A tool from the catalogue follows its own setting.
- The Studio warns about a tool that an agent has and would be refused. Remove it and add it again to choose.
- What you allow when you install or update a pack says which tools are used without asking, and an update that changes this asks again.

A tool that needs a key asks for it. The problem has a "Give it the key" button: paste the key, and it is saved in Credentials and given to the agent. A key that fits by name is chosen for you. Before, the message was about variables and the pack file.

A tool added by hand, or to the library, can take its key as a bearer token, in a header of its own (with text before the key if it needs some), or in its address; a command takes it as a variable. A key typed into an address is refused, and one already in a pack is not shown when you are asked to allow it. The entry is written the way the agent's backend reads it, which for OpenCode it was not.

Enter sends the forms of the Studio.

You can change what is there, where before you could only remove it: a tool or a key on an agent, a tool in the library (it is used only once an administrator allows it again), and from an installed pack you go straight to editing it, or to a copy of your own.

A key that a tool prints is now masked in the activity of a run and in the live view, as it was in the transcript, and in what a lead writes on the run. A tool that comes with a pack is no longer started with Krama's own token for the run.
