import { z } from 'zod';

import { RUNNER_PROTOCOL_VERSION } from './common.js';
import { toHostedRunnerFrame, toRunnerFrameWithoutSecrets, toServerFrame } from './frames.js';
import { rescueAnswer, rescuePoll } from './rescue.js';

/**
 * The JSON Schema of every frame, generated from the zod schemas (ADR-0035, "Compatibility across versions"). The
 * committed copy lives in `schema/v<N>/`; `pnpm generate` rewrites it and `pnpm generate:check` fails when it is stale.
 * Nothing here is written by hand: a change to a schema is a change to these files, in the same commit.
 *
 * The schemas describe the _shape_ of each frame as a receiver accepts it (defaults may be left out; unknown fields
 * are ignored). The rules a shape cannot say (numbering, stream ownership, the security invariants) are in
 * `PROTOCOL.md` sections 4 to 9 and in the conformance kit.
 */

export interface SchemaFile {
  /** Path inside `schema/v<N>/`. */
  file: string;
  /** What the schema accepts. */
  describes: string;
  schema: Record<string, unknown>;
  /**
   * For a schema of something that is not a frame (the bodies of the rescue channel, feature `rescue`): its name. The
   * manifest lists it under `messages` instead of `frames`.
   */
  message?: string;
}

const toJson = (schema: z.ZodType): Record<string, unknown> =>
  z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;

/** The names of the frames a schema accepts, as `t`, `t:method` or `t:event`, in order. */
export function frameNames(schema: Record<string, unknown>): string[] {
  const options = (schema.oneOf ?? schema.anyOf) as Record<string, unknown>[] | undefined;
  if (options) return options.flatMap(frameNames);
  const props = (schema.properties ?? {}) as Record<string, { const?: unknown }>;
  const t = String(props.t?.const);
  const detail = props.method?.const ?? props.event?.const;
  return [detail === undefined ? t : `${t}:${String(detail)}`];
}

/** The schemas of the current protocol version, in the order they are listed in the manifest. */
export function protocolSchemas(): SchemaFile[] {
  const files: SchemaFile[] = [
    {
      file: 'to-server.schema.json',
      describes: 'Every frame a runner (of any kind) may send to the control plane.',
      schema: toJson(toServerFrame),
    },
    {
      file: 'to-runner.schema.json',
      describes:
        'Every frame the control plane may send to a client or in-process runner. No frame can carry a secret value.',
      schema: toJson(toRunnerFrameWithoutSecrets),
    },
    {
      file: 'to-hosted-runner.schema.json',
      describes:
        'Every frame the control plane may send to a hosted runner: the only one in which a `secret.request` answer carries values.',
      schema: toJson(toHostedRunnerFrame),
    },
    {
      file: 'rescue-poll.schema.json',
      describes:
        'Feature `rescue`: the body a runner POSTs to the rescue address when it cannot use the WebSocket. Not a frame.',
      schema: toJson(rescuePoll),
      message: 'rescue.poll',
    },
    {
      file: 'rescue-answer.schema.json',
      describes:
        'Feature `rescue`: the one directive the control plane answers a rescue poll with. Not a frame.',
      schema: toJson(rescueAnswer),
      message: 'rescue.answer',
    },
  ];
  const id = (file: string) =>
    `https://schemas.krama.dev/runner-protocol/v${RUNNER_PROTOCOL_VERSION}/${file}`;
  return files.map((f) => ({
    ...f,
    schema: {
      ...f.schema,
      $id: id(f.file),
      title: `Runner protocol v${RUNNER_PROTOCOL_VERSION}: ${f.file.replace('.schema.json', '')}`,
      description: f.describes,
    },
  }));
}

/** `index.json`: the version, the policy window and each schema file with the frames it accepts. */
export function schemaManifest(files: SchemaFile[] = protocolSchemas()): Record<string, unknown> {
  return {
    protocol: RUNNER_PROTOCOL_VERSION,
    dialect: 'https://json-schema.org/draft/2020-12/schema',
    generatedFrom: '@kramahq/runner-protocol (zod schemas); do not edit by hand',
    schemas: files.map((f) => ({
      file: f.file,
      describes: f.describes,
      ...(f.message ? { messages: [f.message] } : { frames: frameNames(f.schema) }),
    })),
  };
}

/** Every file of `schema/v<N>/` with its exact text (two-space JSON, final newline). */
export function schemaDirectory(): { dir: string; files: Map<string, string> } {
  const schemas = protocolSchemas();
  const files = new Map<string, string>();
  for (const f of schemas) files.set(f.file, `${JSON.stringify(f.schema, null, 2)}\n`);
  files.set('index.json', `${JSON.stringify(schemaManifest(schemas), null, 2)}\n`);
  return { dir: `v${RUNNER_PROTOCOL_VERSION}`, files };
}
