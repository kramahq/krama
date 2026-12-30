---
'kramahq': patch
'@kramahq/contract': patch
'@kramahq/sdk': patch
---

You allow a tool where you need it. In "Add a tool" on an agent, an administrator presses Allow next to a tool that is not allowed yet, reads what it can do and reaches, and it is chosen and ready to add. On your own machine you are the administrator, and the app now says so in its words ("You haven't allowed this tool yet") where it told you to ask one.

A tool you add under Tools is allowed in the same step, because you have just said what it can do and reaches. "Add it without allowing it yet", under More options, keeps the second look. Over the API this is `allow: true` on `POST /tools`; without it a tool waits as before. Both decisions are recorded. Somebody who is not an administrator can still not add or allow a tool.
