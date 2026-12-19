import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

import * as rp from '../src/index.js';

const pkg = (path: string): string => fileURLToPath(new URL(`../${path}`, import.meta.url));
const json = <T>(path: string): T => JSON.parse(readFileSync(pkg(path), 'utf8')) as T;
const fixtures = (name: string) =>
  readdirSync(pkg(`fixtures/${name}`))
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => ({
      file: f,
      ...json<{
        direction: rp.Direction;
        runnerKind: rp.RunnerKind;
        frame: unknown;
        expect?: string[];
      }>(`fixtures/${name}/${f}`),
    }));

const { dir, files } = rp.schemaDirectory();

describe('JSON Schema export', () => {
  it('the committed schema is what the zod schemas generate (run `pnpm generate` after a change)', () => {
    for (const [name, text] of files) {
      const path = `schema/${dir}/${name}`;
      expect(existsSync(pkg(path)), `${path} is missing`).toBe(true);
      expect(readFileSync(pkg(path), 'utf8').replace(/\r\n/g, '\n'), `${path} is stale`).toBe(text);
    }
    const onDisk = readdirSync(pkg(`schema/${dir}`)).sort();
    expect(onDisk).toEqual([...files.keys()].sort());
  });

  it('is published for the current version and names every frame of the protocol', () => {
    expect(dir).toBe(`v${rp.RUNNER_PROTOCOL_VERSION}`);
    const manifest = json<{ schemas: { frames: string[] }[] }>(`schema/${dir}/index.json`);
    const all = new Set(manifest.schemas.flatMap((s) => s.frames));
    for (const m of rp.SERVER_METHOD_NAMES) expect(all, `req:${m}`).toContain(`req:${m}`);
    for (const m of rp.RUNNER_METHOD_NAMES) expect(all, `req:${m}`).toContain(`req:${m}`);
    for (const e of rp.RUNNER_EVENT_NAMES) expect(all, `evt:${e}`).toContain(`evt:${e}`);
    for (const t of ['hello', 'welcome', 'reject', 'ack', 'ping', 'pong', 'close', 'credit', 'err'])
      expect(all, t).toContain(t);
    for (const t of ['http.open', 'http.head', 'http.data', 'http.end', 'http.abort'])
      expect(all, t).toContain(t);
  });

  const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: false });
  const compiled = new Map<string, ReturnType<typeof ajv.compile>>();
  const validator = (direction: rp.Direction, kind: rp.RunnerKind) => {
    const file =
      direction === 'toServer' ? 'to-server' : kind === 'hosted' ? 'to-hosted-runner' : 'to-runner';
    if (!compiled.has(file))
      compiled.set(file, ajv.compile(json<object>(`schema/${dir}/${file}.schema.json`)));
    return compiled.get(file)!;
  };

  it('accepts every valid fixture and every frame of the exchanges', () => {
    for (const fx of fixtures('valid')) {
      const validate = validator(fx.direction, fx.runnerKind);
      expect(validate(fx.frame), `${fx.file}: ${JSON.stringify(validate.errors?.[0])}`).toBe(true);
    }
  }, 30_000);

  /**
   * Rules JSON Schema cannot say: a comparison between two fields, stream parity, base64, the header deny-list and the
   * path rules are refinements in the zod schemas. A runner in another language checks them itself; the `invalid`
   * fixtures are the cases it must refuse (README, "What the schema does not say").
   */
  const NOT_EXPRESSIBLE = new Set([
    'hello-inverted-range.json',
    'http-data-bad-base64.json',
    'http-head-set-cookie.json',
    'http-head-wrong-side.json',
    'http-open-authorization-header.json',
    'http-open-changes-wrong-path.json',
    'http-open-endpoint-wrong-method.json',
    'http-open-endpoint-wrong-path.json',
    'http-open-even-stream-from-server.json',
    'http-open-path-absolute-url.json',
    'http-open-path-dot-segments.json',
    'http-open-path-other-host.json',
    'http-open-relay-authorization.json',
    'http-open-relay-wrong-method.json',
    'workspace-read-absolute.json',
    'workspace-read-escape.json',
  ]);

  it('refuses the invalid fixtures that break only the shape of a frame', () => {
    let checked = 0;
    const accepted: string[] = [];
    for (const fx of fixtures('invalid')) {
      if (!fx.expect?.every((r) => r === 'schema')) continue;
      checked++;
      if (validator(fx.direction, fx.runnerKind)(fx.frame)) accepted.push(fx.file);
    }
    expect(checked).toBeGreaterThan(5);
    // Only the listed ones may pass the shape check, and each of them must still be listed for a reason.
    expect(accepted.sort()).toEqual([...NOT_EXPRESSIBLE].sort());
  });
});
