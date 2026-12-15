/** Names Windows will not create as files, with or without an extension (`CON.txt` is as bad as `CON`). */
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
/** C0 and C1 controls, bidi overrides and isolates, zero-width marks and the BOM: invisible, and a way to fake an extension. */
// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const FORBIDDEN = /[<>:"|?*]/g;
const MAX_NAME = 120;
const MAX_EXTENSION = 16;

/**
 * A file name that is safe to show and to use as one path segment on any platform. Directories are dropped (both
 * kinds of separator), invisible and control characters are removed, characters Windows forbids become `_`, leading
 * dots (hidden files, `..`) and leading or trailing dots and spaces are stripped, reserved Windows names get a `_`
 * in front, and the length is capped while the extension is kept. Never returns an empty string. Unicode letters stay.
 */
export function safeFileName(raw: string, fallback = 'file'): string {
  const last = raw.normalize('NFC').split(/[\\/]/).pop() ?? '';
  let name = last
    .replace(INVISIBLE, '')
    .replace(FORBIDDEN, '_')
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '');
  if (!name) name = fallback;

  const dot = name.lastIndexOf('.');
  let base = dot > 0 ? name.slice(0, dot) : name;
  let ext = dot > 0 ? name.slice(dot) : '';
  if ([...ext].length > MAX_EXTENSION) ext = [...ext].slice(0, MAX_EXTENSION).join('');
  base = [...base].slice(0, MAX_NAME - [...ext].length).join('');
  base = base.replace(/[.\s]+$/, '') || fallback;
  // The part before the first dot decides whether Windows treats it as a device.
  if (RESERVED.test(base.split('.')[0]!)) base = `_${base}`;
  return `${base}${ext}`;
}

/**
 * Gives each name a place of its own: the second `a.txt` becomes `a (2).txt`, the third `a (3).txt`, in the order
 * given, so the same list always gives the same names. Compared without regard to case, as Windows and macOS do.
 * `taken` are names already in use (such as `manifest.json`).
 */
export function uniqueFileNames(names: readonly string[], taken: readonly string[] = []): string[] {
  const used = new Set(taken.map((n) => n.toLowerCase()));
  return names.map((name) => {
    let candidate = name;
    if (used.has(candidate.toLowerCase())) {
      const dot = name.lastIndexOf('.');
      const base = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : '';
      for (let n = 2; ; n++) {
        candidate = `${base} (${n})${ext}`;
        if (!used.has(candidate.toLowerCase())) break;
      }
    }
    used.add(candidate.toLowerCase());
    return candidate;
  });
}
