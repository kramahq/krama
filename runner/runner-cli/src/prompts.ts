import { createInterface } from 'node:readline/promises';

/** Questions asked in the terminal. Tests give scripted answers. */
export interface Prompter {
  /** Free text. An empty answer returns `defaultValue`. */
  ask(question: string, defaultValue?: string): Promise<string>;
  confirm(question: string, defaultYes: boolean): Promise<boolean>;
}

export function terminalPrompter(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Prompter {
  const ask = async (question: string, defaultValue?: string): Promise<string> => {
    const rl = createInterface({ input, output });
    try {
      const answer = (await rl.question(question)).trim();
      return answer || defaultValue || '';
    } finally {
      rl.close();
    }
  };
  return {
    ask,
    async confirm(question, defaultYes) {
      for (;;) {
        const a = (await ask(`${question} ${defaultYes ? '[Y/n]' : '[y/N]'} `)).toLowerCase();
        if (a === '') return defaultYes;
        if (['y', 'yes'].includes(a)) return true;
        if (['n', 'no'].includes(a)) return false;
      }
    },
  };
}

/** A prompter that never asks: every question gets its default. For unattended runs and `--yes`. */
export const defaultsPrompter: Prompter = {
  ask: async (_q, d) => d ?? '',
  confirm: async (_q, d) => d,
};
