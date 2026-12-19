---
'@kramahq/ui': minor
---

Adding an agent from Git no longer needs a secret reference typed by hand. An administrator picks the organisation's stored keys by name (with the provider each was added for, "None" first), and a key added for a variable fills that variable in. Typing a reference stays one choice away for a key kept in an external store; a reference that matches no stored key is flagged before the agent is installed, with a link to add one. Anyone who may not read the key list keeps the text field.
