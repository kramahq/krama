import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { verifyBundle } from '@kramahq/server';
import type { Io } from '../cli.js';

export const AUDIT_USAGE = `krama audit verify <bundle> [--json] [--allow-unsealed]

Checks a bundle exported with GET /runs/{id}/transcript/export or GET /audit/export, here, without a
server: every record's hash, the link from each record to the one before, positions without gaps, every
body against its hash, the manifest, and a run's seal. Says where the first break is. To also check a
bundle against the server that wrote it, send it to POST /audit/verify.
A run's transcript is sealed when the run ends. Without the seal nothing shows where it ended, so one that
was cut short looks like one exported while the run was going: that is reported, and is not a pass.
Exits 0 when the bundle is whole, 1 when it is not or has no seal, 2 when it could not run.

  --json            print the result as JSON
  --allow-unsealed  pass a transcript with no seal (one you exported before the run ended, or of a run that
                    ended on a Krama before 0.2.0, which wrote no seals)
`;

/** `krama audit verify`: a bundle checked on this computer, against itself. */
export async function auditCommand(argv: string[], io: Io): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === '--help' || sub === '-h') {
    io.out(AUDIT_USAGE);
    return 0;
  }
  if (sub !== 'verify') {
    io.err(AUDIT_USAGE);
    return 2;
  }
  let args;
  try {
    args = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        json: { type: 'boolean' },
        'allow-unsealed': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    io.err(`${e instanceof Error ? e.message : String(e)}\n\n${AUDIT_USAGE}`);
    return 2;
  }
  if (args.values.help) {
    io.out(AUDIT_USAGE);
    return 0;
  }
  const file = args.positionals[0];
  if (!file) {
    io.err(AUDIT_USAGE);
    return 2;
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(readFileSync(file));
  } catch (e) {
    io.err(`Cannot read ${file}: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const { bundle, ...result } = verifyBundle(bytes);
  const unsealed = result.ok && result.complete === false;
  if (args.values.json) io.out(`${JSON.stringify(result, null, 2)}\n`);
  else {
    const what =
      result.kind === 'run'
        ? `the transcript of ${result.runId ?? 'a run'}`
        : result.kind === 'control'
          ? 'the control audit'
          : 'the bundle';
    const span = bundle?.manifest.span
      ? `, ${bundle.manifest.span.from} to ${bundle.manifest.span.to}`
      : '';
    if (result.ok) {
      io.out(
        unsealed
          ? `NOT SEALED: the ${result.count} records of ${what} are unchanged and in order${span}, but nothing shows that it ends here. Either it was exported before the run ended, or the run ended on a Krama that wrote no seals (before 0.2.0), or its end was removed.\n`
          : `OK: ${what} is whole (${result.count} records${span}).\n`,
      );
      if (result.seal) io.out(`It holds the record its seal names (${result.seal.seq}).\n`);
      const gaps = bundle?.manifest.gaps ?? [];
      if (gaps.length)
        io.out(
          `The capture reported ${gaps.length} gap(s): ${gaps.map((g) => g.reason).join(', ')}.\n`,
        );
      io.out(
        'Checked against itself only; POST /audit/verify also checks it against the server.\n',
      );
    } else {
      const b = result.firstBreak!;
      io.out(
        `BROKEN: ${what} fails at record ${b.seq} (${b.reason.replace(/_/g, ' ')})${b.detail ? `: ${b.detail}` : ''}.\n`,
      );
    }
  }
  return result.ok && (!unsealed || args.values['allow-unsealed']) ? 0 : 1;
}
