import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from '@/components/ui/base/table';
import { Fragment, type ReactNode } from 'react';

/**
 * Markdown as agents write it in the files they leave behind: headings, paragraphs, lists, tables, quotes, code, bold,
 * italics and links. It builds React elements and never sets HTML, so markup in the file is shown as text; a link is
 * made only for http(s), and images are not fetched.
 */
function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*)|(\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const [tok, code, strong, em] = m;
    if (code)
      out.push(
        <code key={i++} className="measured rounded-md bg-hover px-1 py-px text-[0.92em]">
          {code.slice(1, -1)}
        </code>,
      );
    else if (strong)
      out.push(
        <strong key={i++} className="font-medium">
          {inline(strong.slice(2, -2))}
        </strong>,
      );
    else if (em) out.push(<em key={i++}>{inline(em.slice(1, -1))}</em>);
    else {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok)!;
      out.push(
        <a
          key={i++}
          href={link[2]}
          target="_blank"
          rel="noopener noreferrer"
          className="underline decoration-line2 underline-offset-4 transition-colors duration-150 hover:decoration-ink"
        >
          {link[1]}
        </a>,
      );
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const cells = (line: string): string[] =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());

const HEADING = /^(#{1,6})\s+(.*)$/;
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const RULE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const SIZES = ['text-2xl', 'text-xl', 'text-lg', 'text-base', 'text-sm', 'text-sm'];

const startsBlock = (l: string): boolean =>
  l.startsWith('```') || HEADING.test(l) || ITEM.test(l) || RULE.test(l) || l.startsWith('>');

export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: ReactNode[] = [];
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    let m: RegExpExecArray | null;
    if (line.trim() === '') {
      i++;
    } else if (line.startsWith('```')) {
      const body: string[] = [];
      for (i++; i < lines.length && !lines[i]!.startsWith('```'); i++) body.push(lines[i]!);
      i++;
      out.push(
        <pre
          key={key++}
          className="measured scroll-thin my-3 overflow-x-auto well p-3 text-xs leading-5"
        >
          {body.join('\n')}
        </pre>,
      );
    } else if ((m = HEADING.exec(line))) {
      const level = m[1]!.length;
      const Tag = `h${Math.min(6, level + 2)}` as 'h3';
      out.push(
        <Tag key={key++} className={`mt-5 mb-2 font-medium first:mt-0 ${SIZES[level - 1]}`}>
          {inline(m[2]!)}
        </Tag>,
      );
      i++;
    } else if (RULE.test(line)) {
      out.push(<hr key={key++} className="my-4 border-0 border-t border-line" />);
      i++;
    } else if (line.includes('|') && TABLE_SEP.test(lines[i + 1] ?? '')) {
      const head = cells(line);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i]!.includes('|'); i++) rows.push(cells(lines[i]!));
      out.push(
        <div key={key++} className="my-3 overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                {head.map((c, x) => (
                  <TableHead key={x} className="whitespace-normal px-2 py-1 text-left font-medium">
                    {inline(c)}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r, y) => (
                <TableRow key={y}>
                  {r.map((c, x) => (
                    <TableCell key={x} className="whitespace-normal px-2 py-1 align-top">
                      {inline(c)}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>,
      );
    } else if ((m = ITEM.exec(line))) {
      const ordered = /\d/.test(m[2]!);
      const items: { depth: number; text: string }[] = [];
      for (; i < lines.length; i++) {
        const l = lines[i]!;
        const it = ITEM.exec(l);
        if (it) items.push({ depth: Math.min(3, it[1]!.length >> 1), text: it[3]! });
        else if (l.trim() !== '' && /^\s+/.test(l) && items.length)
          items[items.length - 1]!.text += ` ${l.trim()}`;
        else break;
      }
      const Tag = ordered ? 'ol' : 'ul';
      out.push(
        <Tag
          key={key++}
          start={ordered ? parseInt(m[2]!, 10) : undefined}
          className={`my-2 space-y-1 pl-6 ${ordered ? 'list-decimal' : 'list-disc'}`}
        >
          {items.map((it, x) => (
            <li key={x} style={it.depth ? { marginLeft: `${it.depth * 1.25}rem` } : undefined}>
              {inline(it.text)}
            </li>
          ))}
        </Tag>,
      );
    } else if (line.startsWith('>')) {
      const body: string[] = [];
      for (; i < lines.length && lines[i]!.startsWith('>'); i++)
        body.push(lines[i]!.replace(/^>\s?/, ''));
      out.push(
        <blockquote key={key++} className="my-3 border-l-2 border-line2 pl-3 text-ink2">
          {inline(body.join(' '))}
        </blockquote>,
      );
    } else {
      const body = [line];
      for (i++; i < lines.length && lines[i]!.trim() !== '' && !startsBlock(lines[i]!); i++)
        body.push(lines[i]!);
      out.push(
        <p key={key++} className="my-2 first:mt-0">
          {body.map((l, x) => (
            <Fragment key={x}>
              {x > 0 && <br />}
              {inline(l)}
            </Fragment>
          ))}
        </p>,
      );
    }
  }
  return <div className="text-sm leading-relaxed break-words">{out}</div>;
}
