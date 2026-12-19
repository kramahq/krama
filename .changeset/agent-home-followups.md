---
'@kramahq/contract': minor
'@kramahq/builder': minor
'@kramahq/sdk': minor
---

Finish the git home's agents. An independent agent kept in the git home is changed in the app
(`PUT /git-home/agents/{id}`: description, model, instructions or its whole `config.json`, with a `preview` diff), as
a commit by the person followed by the push. A pack that pins an older commit of it says an update is available
(`home.behind` on the Studio outline, `uses[].behind` on the agent), and `POST /git-home/agents/{id}/update` moves the
Studio packs to the newest commit in one step after a preview. The Studio change `bringIntoPack` brings an agent taken
from git back into its pack, and `pinAgent` moves the commit a pack pins. `DELETE /git-home/agents/{id}` and
`DELETE /git-home/repositories/{name}/packs/{pack}` remove an agent or a pack from the home, refused while a pack, an
installed agent or a run still uses it, saying which; `GET /git-home/repositories/{name}/contents` lists what a
repository holds. `makeIndependent` on an agent taken from git elsewhere (a reviewed agent) makes an editable copy in
the git home. A push that did not reach the remote is tried again by itself with a bounded backoff, told from the
repository after a restart, and shown as `push.retry`.
