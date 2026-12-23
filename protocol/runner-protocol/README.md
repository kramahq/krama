# @kramahq/runner-protocol

The runner protocol of [Krama](https://github.com/kramahq/krama): what travels between a **runner** (the small program
that starts and supervises agents on one machine) and the **control plane**. It is the contract between two programs
that are released separately, so it is published in a form a program in any language can use.

| What                | Where                                                       | For                                                             |
| ------------------- | ----------------------------------------------------------- | --------------------------------------------------------------- |
| The text            | [`PROTOCOL.md`](./PROTOCOL.md)                              | What each frame means and the rules a schema cannot say         |
| JSON Schema         | `schema/v1/`                                                | Check every frame you send and receive                          |
| Fixtures            | `fixtures/valid`, `fixtures/invalid`                        | One valid frame for everything, one invalid frame for each rule |
| Rescue channel      | `fixtures/rescue/`, `schema/v1/rescue-*.schema.json`        | The bodies of the HTTPS fallback poll (feature `rescue`)        |
| Conformance kit     | `conformance/v1/` and [its README](./conformance/README.md) | Scripted exchanges that show what the link layer must do        |
| TypeScript contract | `import ... from '@kramahq/runner-protocol'`                | The zod schemas the above are generated from, with types        |

Everything is versioned by the protocol version. A new version gets `schema/v2/` and `conformance/v2/`; the control
plane speaks the current version and the previous one (PROTOCOL.md section 10), so a runner built for version _N_ keeps
working through the release that introduces _N_+1.

## Writing a runner in another language

1. **Read `PROTOCOL.md`.** Sections 3 to 7 are the link: handshake and version negotiation, numbering, acknowledgement,
   resume, credit and heartbeat. Section 8 is the message catalogue and section 9 the security invariants.
2. **Check every frame with the schema.** `schema/v1/to-server.schema.json` accepts what a runner may send;
   `to-runner.schema.json` accepts what a client or in-process runner may receive (it has no frame that can carry a
   secret value) and `to-hosted-runner.schema.json` what a hosted runner may receive. They are JSON Schema 2020-12
   with one `oneOf` over all frames; `schema/v1/index.json` lists the frames each file accepts. Any validator for that
   dialect works. Unknown fields are not an error: a receiver ignores them.
3. **Apply the rules the schema cannot say.** A schema describes the shape of one frame. These are yours to check, and
   the `fixtures/invalid` frames are the cases you must refuse: stream ids (odd from the control plane, even from the
   runner), base64 data, header and path rules, and the invariants of section 9 (no addresses, no commands, no secret
   value towards a client runner).
4. **Play the conformance kit** (`conformance/v1/*.json`). It is the written-down behaviour of the link: what an
   implementation sends after `hello`, how a session resumes after a drop and when it resets, that a request that does
   something is never opened twice, how credit works, and which `close` code answers which invalid frame. Its
   [README](./conformance/README.md) gives the file format and the matching rules. It needs no network and no clock
   if your harness can move time on; it is a replay of frames.
5. **Negotiate.** Offer the range of versions you speak in `hello`, accept the version in `welcome`, and offer only
   the features you implement. On `reject` with `version_unsupported` stop and tell the user which end to update (the
   `supported` range in the reject says what the control plane speaks).

## Using the schema and kit from this package

```ts
import schema from '@kramahq/runner-protocol/schema/v1/to-server.schema.json' with { type: 'json' };
import hello from '@kramahq/runner-protocol/fixtures/valid/hello-client.json' with { type: 'json' };
```

The package exports `./schema/*`, `./conformance/*`, `./fixtures/*` and `./PROTOCOL.md`. The files are plain JSON and
Markdown, so they can also be copied from the npm tarball or from this repository.

## Staying in step

The schemas in the TypeScript contract are the source of truth today. `schema/v1/` is generated from them:

```sh
pnpm --filter @kramahq/runner-protocol generate        # rewrite schema/v1 after a change to a schema
pnpm --filter @kramahq/runner-protocol generate:check  # fails when the committed schema is stale (run by lint)
```

The kit is played against the TypeScript link in `@kramahq/runner-link` on every test run, both against its runner side
and its control-plane side, so the kit and the implementation cannot drift apart. The control plane's tests also run it
against recent runner releases.

Any change to the protocol follows section 10 of `PROTOCOL.md`: an additive change goes behind a feature; a breaking
change is a new version, with its own schema and kit, and the older one is kept for a window.

## Licence

Apache-2.0.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli) and [`@kramahq/runner-cli`](https://github.com/kramahq/krama/tree/main/runner/runner-cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`. This package is pre-1.0 and its API can change in any release.

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/protocol/runner-protocol)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
