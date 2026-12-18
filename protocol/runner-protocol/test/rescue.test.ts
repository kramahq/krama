import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

import * as rp from '../src/index.js';

const pkg = (path: string): string => fileURLToPath(new URL(`../${path}`, import.meta.url));
const json = <T>(path: string): T => JSON.parse(readFileSync(pkg(path), 'utf8')) as T;

interface RescueFixture {
  message: rp.RescueMessageKind;
  body: unknown;
  why?: string;
  expect?: rp.RescueRule[];
}
const load = (dir: 'valid' | 'invalid') =>
  readdirSync(pkg(`fixtures/rescue/${dir}`))
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => [f, json<RescueFixture>(`fixtures/rescue/${dir}/${f}`)] as const);

const valid = load('valid');
const invalid = load('invalid');
const rules = (c: { ok: boolean; violations?: rp.RescueViolation[] }) =>
  c.ok ? [] : [...new Set(c.violations!.map((v) => v.rule))];

describe('rescue channel fixtures (feature `rescue`)', () => {
  for (const [file, fx] of valid)
    it(`valid/${file} passes the gate`, () => {
      const check = rp.checkRescueMessage(fx.message, fx.body);
      expect(check.ok, JSON.stringify(rules(check))).toBe(true);
    });

  for (const [file, fx] of invalid)
    it(`invalid/${file} is refused: ${fx.why}`, () => {
      const check = rp.checkRescueMessage(fx.message, fx.body);
      expect(check.ok).toBe(false);
      expect(rules(check)).toEqual(expect.arrayContaining(fx.expect!));
    });

  it('there is a valid fixture for every reason and every directive', () => {
    const reasons = new Set(
      valid
        .filter(([, f]) => f.message === 'poll')
        .map(([, f]) => (f.body as rp.RescuePoll).reason),
    );
    expect([...reasons].sort()).toEqual([...rp.RESCUE_REASONS].sort());
    const directives = new Set(
      valid
        .filter(([, f]) => f.message === 'answer')
        .map(([, f]) => (f.body as rp.RescueAnswer).directive.do),
    );
    expect([...directives].sort()).toEqual([...rp.RESCUE_DIRECTIVES].sort());
  });

  it('there is an invalid fixture for each way the channel must not be used, both ways', () => {
    for (const kind of ['poll', 'answer'] as const) {
      const seen = new Set(
        invalid.filter(([, f]) => f.message === kind).flatMap(([, f]) => f.expect ?? []),
      );
      for (const rule of [
        'no_frame_in_rescue',
        'no_arbitrary_target',
        'no_credential_in_rescue',
        'schema',
      ] as const)
        expect(seen, `${kind}: ${rule}`).toContain(rule);
    }
  });

  it('refuses a body that is not small', () => {
    const check = rp.checkRescueMessage('poll', {
      reason: 'unknown',
      attempts: 1,
      note: 'x'.repeat(rp.MAX_RESCUE_BODY_BYTES),
    });
    expect(rules(check)).toContain('too_large');
  });

  it('the published JSON Schema accepts every valid rescue message', () => {
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    const schemas = {
      poll: ajv.compile(json<object>('schema/v1/rescue-poll.schema.json')),
      answer: ajv.compile(json<object>('schema/v1/rescue-answer.schema.json')),
    };
    for (const [file, fx] of valid) expect(schemas[fx.message](fx.body), file).toBe(true);
    // A key the channel must not carry is outside the shape too, so a runner in another language refuses it as well.
    for (const [file, fx] of invalid)
      if (fx.expect?.some((r) => r !== 'schema' && r !== 'no_credential_in_rescue'))
        expect(schemas[fx.message](fx.body), file).toBe(false);
  });
});

describe('retry_at', () => {
  const home = 'wss://krama.example/api/v1/runners/connect';

  it('is used only for the service itself or an origin the runner allows', () => {
    expect(rp.acceptRetryAt('wss://krama.example/alt/connect', home)?.href).toBe(
      'wss://krama.example/alt/connect',
    );
    expect(rp.acceptRetryAt('https://krama.example/alt/connect', home)?.protocol).toBe('wss:');
    expect(rp.acceptRetryAt('wss://evil.example/connect', home)).toBeUndefined();
    expect(rp.acceptRetryAt('wss://krama.example:8443/connect', home)).toBeUndefined();
    expect(
      rp.acceptRetryAt('wss://ws.krama.example/connect', home, ['https://ws.krama.example'])?.host,
    ).toBe('ws.krama.example');
  });

  it('never goes from TLS to clear text, nor carries credentials', () => {
    expect(rp.acceptRetryAt('ws://krama.example/connect', home)).toBeUndefined();
    expect(rp.acceptRetryAt('wss://u:p@krama.example/connect', home)).toBeUndefined();
    expect(rp.acceptRetryAt('wss://krama.example/connect?token=x', home)).toBeUndefined();
    expect(rp.acceptRetryAt('not a url', home)).toBeUndefined();
    // A development server on loopback speaks clear text to itself.
    expect(
      rp.acceptRetryAt('ws://127.0.0.1:4747/x', 'ws://127.0.0.1:4747/api/v1/runners/connect')?.href,
    ).toBe('ws://127.0.0.1:4747/x');
  });

  it('the rescue address sits beside the connect address', () => {
    expect(rp.rescueUrlFor(home).href).toBe('https://krama.example/api/v1/runners/rescue');
    expect(rp.rescueUrlFor('ws://127.0.0.1:4747/api/v1/runners/connect').href).toBe(
      'http://127.0.0.1:4747/api/v1/runners/rescue',
    );
    expect(rp.rescueUrlFor('wss://h.example/custom').href).toBe('https://h.example/custom/rescue');
  });

  it('is a feature, not a change of version', () => {
    expect(rp.featureName.safeParse(rp.RESCUE_FEATURE).success).toBe(true);
    expect(rp.RUNNER_PROTOCOL_VERSION).toBe(1);
  });
});
