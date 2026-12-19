# The identity key: one per deployment, checked at start, rotatable

Issue #90. The identity key (`KRAMA_IDENTITY_KEY`, else `<home>/identity.key`) seals what the database must keep
secret:

- provider credentials
- sessions' ID tokens
- sign-in attempts
- the authorization server's artifacts and signing keys
- through keys derived from it for each organisation, that organisation's secrets and Vault token

Every replica that shares a database must hold the same key.

## The check at start

The database keeps a check record in `deployment_settings` (`identity-key-check`): the key's fingerprint (the first 8
bytes of its SHA-256, which is not secret) and a short value sealed with the key. On start, under an advisory lock:

| The database names      | Result                                                                                                                            |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| nothing yet             | The key is recorded, unless the database holds sealed values and none is under a key the server holds. Then the start is refused. |
| this server's key       | Start, as before.                                                                                                                 |
| a key in `..._PREVIOUS` | **Rotate** (below), then start.                                                                                                   |
| any other key           | The start is refused: `IdentityKeyError`, exit code 2.                                                                            |

The refusal names both fingerprints and where this server's key came from. It never shows a key. Without this check, a
replica with its own `identity.key` started normally and then could not read anything the others had sealed.

## Rotation

1. Generate a key: `openssl rand -base64 32`.
2. Start every server with `KRAMA_IDENTITY_KEY=<new>` and `KRAMA_IDENTITY_KEY_PREVIOUS=<old>`. A comma-separated list
   is allowed. The previous keys need `KRAMA_IDENTITY_KEY` to be set.
3. The first server to start opens every sealed value with the old key, seals it again with the new one and moves the
   record, all in one transaction. It prints `Identity key: rotated from <old> to <new>`. The others then find the new
   key recorded.
4. While `..._PREVIOUS` is set, each start also moves any value still under an old key. This covers what a replica that
   was not restarted yet wrote. After every replica runs the new key, remove `KRAMA_IDENTITY_KEY_PREVIOUS` and restart.

A value that no key given can open is left as it is and reported (`identity-key` on the error output). It reads as
absent, as before: a connection without its credential, a session without its logout hint.

What a rotation ends: keys derived from the identity key for short-lived purposes (runner sign-in cookies, replica join
tokens) are not stored, so they simply change. An unfinished runner sign-in or an unused join token from before the
restart has to be started again.

During a rolling restart, replicas still on the old key cannot read values the new ones seal. Restart them promptly.
They are refused when they restart with the old key alone.

The row-level security exception `app.key_rotation = 'all'` (migration 0012) lets the rotating transaction see every
session, sign-in attempt and authorization artifact. Only that transaction sets it. Tenant tables need no exception: the
rotation reads them one organisation at a time.
