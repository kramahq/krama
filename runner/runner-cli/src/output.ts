/**
 * What the command line says. End users get plain sentences (`say`); administrators get the detail with `--verbose`
 * (`detail`). Nothing prints a stack trace or an internal name unless `--verbose` is on.
 */
export interface Printer {
  readonly verbose: boolean;
  /** A plain line for the person. */
  say(line?: string): void;
  /** A line for administrators: shown only with `--verbose`. */
  detail(line: string): void;
  /** A problem, on the error stream. */
  problem(line: string): void;
}

export function createPrinter(
  io: { out(text: string): void; err(text: string): void },
  verbose: boolean,
): Printer {
  return {
    verbose,
    say: (line = '') => io.out(`${line}\n`),
    detail: (line) => {
      if (verbose) io.out(`  ${line}\n`);
    },
    problem: (line) => io.err(`${line}\n`),
  };
}

/** Two-column text for `status --verbose`. */
export function table(rows: readonly (readonly [string, string])[]): string[] {
  const width = Math.max(0, ...rows.map(([k]) => k.length));
  return rows.map(([k, v]) => `  ${k.padEnd(width)}  ${v}`);
}
