---
'@kramahq/runner-hub': minor
'@kramahq/runner-cli': minor
'@kramahq/runner-container': minor
'@kramahq/ui': minor
'@kramahq/mock': minor
---

Follow-ups to the rescue channel (#146). The web app shows a machine whose WebSocket is blocked as "Reaching Krama through the fallback", with the server's hint for anyone and the reason, attempts and times for administrators, instead of plain "offline". `krama runner status` says when the runner reaches Krama through the fallback and why (`--verbose` adds the detail). The container runner (hosted sandboxes) and the development runner offer the `rescue` feature too, polling with the same credential as their connection. With several server replicas, each tells the others which runners poll its rescue desk, so any replica lists them, and a replica that wants a runner whose poll another replica holds asks that replica to nudge it.
