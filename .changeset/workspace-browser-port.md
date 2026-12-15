---
'@kramahq/engine': minor
'@kramahq/runner-hub': minor
'@kramahq/runner-core': minor
'@kramahq/runner-protocol': patch
'@kramahq/server': minor
---

Workspaces are read through the runner. The engine gets a `WorkspaceBrowser` port (workspaces of a run, tree, file read by range, git status, diff). The hub answers it with the protocol's `workspace.*` requests (`RunnerWorkspaceBrowser`) and the runner answers them in `LinkedRunner` (`WorkspaceFiles`): a path stays relative, never leaves the workspace after links are followed, names Windows opens as devices or streams are refused, and every answer is bounded. The workspaces API uses the port instead of the server's disk, with the same routes and answers; `path` of a workspace is now the runner's own name (`runs/<run>/shared`), not a path on its disk, and an unreachable runner answers 503. `workspace.read` may carry `modifiedAt`, from which the API builds its `ETag`.
