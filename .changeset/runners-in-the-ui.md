---
'@kramahq/ui': minor
'@kramahq/mock': minor
---

Machines in the web app. "Connect a machine" gives one copyable command for the person's operating system (macOS and Linux, or Windows), says that the browser opens to approve it, and shows the machine as soon as it attaches. A "Machines" list shows each machine with a plain status (online, offline since, revoked), its owner and type, and a revoke that says what happens before it does it; details (id, key thumbprint, operating system, version, how and when it was attached) sit under "Details". Administrators also get device-code instructions, one-time enrolment tokens (shown once) and the attach settings under "Advanced". A run on a machine links to it, and "New run" offers "Run on: Automatic" once a machine is attached. The mock API serves the runner routes and can simulate a machine attaching (`POST /__mock/runners`).
