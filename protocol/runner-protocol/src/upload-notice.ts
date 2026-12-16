import { DEFAULT_MAX_CHANGE_FILE_BYTES } from './changes.js';

/**
 * What a runner on a person's machine sends to Krama, and what it never sends (owner decision OD5, ADR-0013, ADR-0035
 * "Data"). The attach approval page and the runner's own connect flow show this, from this one place, so the two never
 * say different things. It is data, so a page can lay it out and a terminal can print it; `uploadNoticeText` is the plain
 * form. When the machine's policy lowers the size limit the notice is built with that limit.
 */
export interface UploadNoticeItem {
  /** A stable name, for tests and for a page that wants to mark one. */
  id: string;
  /** A short line a person can scan. */
  title: string;
  /** One more sentence of detail. */
  detail: string;
}

export interface UploadNotice {
  /** Shown first: the one-sentence summary. */
  summary: string;
  uploaded: readonly UploadNoticeItem[];
  neverUploaded: readonly UploadNoticeItem[];
  /** The size limit the notice was built with, in bytes. */
  maxFileBytes: number;
  /** Where to change it, for the person on the machine. */
  footer: string;
}

/** "1 MiB", "512 KiB", "300 bytes". */
export function formatUploadLimit(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MiB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} bytes`;
}

export function uploadNotice(o: { maxFileBytes?: number } = {}): UploadNotice {
  const maxFileBytes = o.maxFileBytes ?? DEFAULT_MAX_CHANGE_FILE_BYTES;
  const limit = formatUploadLimit(maxFileBytes);
  return {
    summary:
      'While this computer runs agents for your organisation, Krama keeps a complete record of each run.',
    uploaded: [
      {
        id: 'transcript',
        title: 'The transcript',
        detail: 'Everything said in the run: the messages between you, the agents and Krama.',
      },
      {
        id: 'tool-calls',
        title: 'Tool calls and their results',
        detail: 'Which tools the agents used, with what, and what came back.',
      },
      {
        id: 'usage',
        title: 'Usage',
        detail: 'Tokens used and cost, as the model provider reports them.',
      },
      {
        id: 'workspace-changes',
        title: 'Changes to the files the agents work in',
        detail: `After each turn, which files changed and how, with the content of changed files up to ${limit} each. Larger files and files that are not text go up as a name, a size and a fingerprint only; Krama can read them from this computer while it is online.`,
      },
    ],
    neverUploaded: [
      {
        id: 'secret-values',
        title: 'Secret values',
        detail:
          'Keys and passwords stay on this computer. Krama only ever sees their names, and hides their values in anything that leaves.',
      },
      {
        id: 'cli-logins',
        title: 'Your sign-ins to command-line tools',
        detail: 'The logins your agent tools use on this computer are never sent.',
      },
      {
        id: 'outside-workspace',
        title: "Files outside the agents' workspaces",
        detail:
          'Nothing else on this computer is read or sent. Agents can only be started in the folders you allow.',
      },
    ],
    maxFileBytes,
    footer:
      "You can lower the size limit, or approve less, in this computer's own settings. Nothing is sent before you approve.",
  };
}

/** The notice as plain lines, for a terminal or a text email. */
export function uploadNoticeText(n: UploadNotice = uploadNotice()): string[] {
  const block = (title: string, items: readonly UploadNoticeItem[]) => [
    title,
    ...items.flatMap((i) => [`  - ${i.title}: ${i.detail}`]),
  ];
  return [
    n.summary,
    '',
    ...block('Krama receives:', n.uploaded),
    '',
    ...block('Krama never receives:', n.neverUploaded),
    '',
    n.footer,
  ];
}
