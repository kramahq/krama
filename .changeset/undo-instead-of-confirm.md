---
'@kramahq/ui': minor
---

Actions that can be taken back no longer ask "are you sure" first. Pausing a schedule, disabling a pack, deleting a schedule and removing a pack happen on one click and a toast offers "Undo" for 8 seconds (also Ctrl+Z, and the wait stops while the pointer or keyboard is on the toast). Deleting a schedule or removing a pack is held until the time is up, so closing the tab in that time keeps it; if the server then refuses, the item comes back with the reason. Revoking a machine, removing a credential and stopping a run still ask first, because they cannot be undone.
