---
'@kramahq/contract': minor
'@kramahq/sdk': minor
---

Add the official source: one repository and one pinned commit (by default `kramahq/krama-packs` at the commit the
release was built against) that the reviewed agents and the built-in packs both come from. An operator can point it at
a fork or turn it off with `officialSource` in `policy.json`, `KRAMA_OFFICIAL_SOURCE` and `KRAMA_OFFICIAL_SOURCE_SHA`,
or `--official-source` and `--official-source-sha`. The pin must be a full commit.

Every pack in that repository at the pin is in the Packs catalogue as `available`, marked by the new optional
`Pack.official` (`{ url, sha }`), and installs through the usual preview, consent and digest-pinned install. An official
pack installed at another commit shows `update_available`; moving to the pin is the usual update with its diff. The git
home and Studio remotes refuse the official source as a place to write, and Krama never pushes to it.
