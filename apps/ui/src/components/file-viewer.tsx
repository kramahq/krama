import { useQuery } from '@tanstack/react-query';
import { Download, Maximize2, Minimize2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { formatBytes, saveBlob } from '@/lib/attachments';
import { cn } from '@/lib/cn';
import { fetchFile, imageTypeOf, previewOf, type FileRef } from '@/lib/run-files';
import { Markdown } from './markdown';
import { Button, Segmented, Skeleton } from './ui/primitives';
import { useToast } from './ui/toast';

/** Above this a file is offered as a download only: it is not read into the page to look at. */
export const PREVIEW_MAX_BYTES = 5 * 1024 * 1024;

/**
 * A page an agent wrote, shown as a page. It is untrusted: it runs in an iframe without `allow-same-origin`, so it has
 * an opaque origin and cannot reach this app, its storage or its token, and the frame document is served with a CSP
 * that allows it no network. The HTML is handed over by message, never put into this document.
 */
export function HtmlFrame({
  html,
  title,
  className,
}: {
  html: string;
  title: string;
  className?: string;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const win = frame.current?.contentWindow;
      if (!win || e.source !== win || e.data !== 'krama-frame-ready') return;
      // An opaque origin cannot be named as a target; the only window this goes to is the frame's.
      win.postMessage({ kramaHtml: html }, '*');
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [html]);
  return (
    <iframe
      ref={frame}
      title={title}
      src="/artifact-frame.html"
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      // A page without a background of its own is drawn on the card; in dark theme the browser gives the light page its own paper.
      className={cn('block w-full border-0 bg-raised', className)}
    />
  );
}

const MODES = [
  { value: 'view', label: 'Preview' },
  { value: 'source', label: 'Source' },
] as const;

/** One file of a run, opened: rendered where that is safe, and always downloadable. */
export function FileViewer({ runId, file }: { runId: string; file: FileRef }) {
  const toast = useToast();
  const kind = previewOf(file.name, file.kind === 'artifact' ? file.mediaType : undefined);
  const tooBig = (file.size ?? 0) > PREVIEW_MAX_BYTES;
  const show = kind !== 'none' && !tooBig;
  const [mode, setMode] = useState<'view' | 'source'>('view');
  const [full, setFull] = useState(false);
  const [saving, setSaving] = useState(false);

  const content = useQuery({
    queryKey: ['run-file', runId, file.key, file.size] as const,
    queryFn: async ({ signal }) => {
      const blob = await fetchFile(runId, file, signal);
      if (blob.size > PREVIEW_MAX_BYTES) return { blob, text: undefined };
      return { blob, text: kind === 'image' ? undefined : await blob.text() };
    },
    enabled: show,
    retry: false,
  });

  const blob = content.data?.blob;
  const imageUrl = useMemo(
    () =>
      kind === 'image' && blob
        ? URL.createObjectURL(new Blob([blob], { type: imageTypeOf(file.name) }))
        : undefined,
    [kind, blob, file.name],
  );
  useEffect(
    () => () => {
      if (imageUrl) URL.revokeObjectURL(imageUrl);
    },
    [imageUrl],
  );

  useEffect(() => {
    if (!full) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFull(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [full]);

  async function download() {
    setSaving(true);
    try {
      saveBlob(blob ?? (await fetchFile(runId, file)), file.name);
    } catch (e) {
      toast.error('Could not download the file', (e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const note = (text: string) => <p className="m-0 p-6 text-sm text-ink2">{text}</p>;
  const text = content.data?.text;
  let body;
  if (!show)
    body = note(
      tooBig
        ? 'This file is too large to show here. Download it to open it.'
        : 'This kind of file cannot be shown here. Download it to open it.',
    );
  else if (content.isError)
    body = (
      <p role="alert" className="m-0 p-6 text-sm text-bad">
        {content.error.message}
      </p>
    );
  else if (!content.data) body = <Skeleton className="m-4 h-40" />;
  else if (kind === 'image')
    body = <img src={imageUrl} alt={file.name} className="mx-auto block max-w-full p-4" />;
  else if (text === undefined)
    body = note('This file is too large to show here. Download it to open it.');
  else if (kind === 'html' && mode === 'view')
    body = (
      <HtmlFrame
        html={text}
        title={file.name}
        className={full ? 'min-h-0 flex-1' : 'h-[min(70vh,640px)]'}
      />
    );
  else if (kind === 'markdown' && mode === 'view')
    body = (
      <div className="p-5">
        <Markdown text={text} />
      </div>
    );
  else
    body = (
      <pre className="measured m-0 min-h-full p-4 text-xs leading-5 break-words whitespace-pre-wrap">
        {text}
      </pre>
    );

  return (
    <section
      aria-label={`File ${file.name}`}
      className={cn(
        'flex min-w-0 flex-col overflow-hidden rounded-card border border-line bg-raised',
        full && 'fixed inset-2 z-50 animate-fade border-line2 shadow-pop',
      )}
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="truncate text-sm font-medium">{file.name}</div>
          <div className="flex min-w-0 gap-3 text-xs text-ink3">
            {file.kind === 'workspace' ? (
              <span className="measured truncate">{file.path}</span>
            ) : (
              <span className="truncate">Saved by the agents</span>
            )}
            {file.size !== undefined && (
              <span className="measured shrink-0">{formatBytes(file.size)}</span>
            )}
          </div>
        </div>
        {show && (kind === 'html' || kind === 'markdown') && (
          <Segmented label="Show as" value={mode} onChange={setMode} options={MODES} />
        )}
        {show && kind === 'html' && (
          <Button size="sm" variant="ghost" onClick={() => setFull(!full)}>
            {full ? (
              <Minimize2 className="size-3.5" aria-hidden />
            ) : (
              <Maximize2 className="size-3.5" aria-hidden />
            )}
            {full ? 'Exit full screen' : 'Full screen'}
          </Button>
        )}
        <Button size="sm" busy={saving} onClick={() => void download()}>
          <Download className="size-3.5" aria-hidden /> Download
        </Button>
      </header>
      <div
        className={cn(
          'min-h-0',
          full ? 'flex flex-1 flex-col overflow-auto' : 'max-h-[75vh] overflow-auto',
        )}
      >
        {body}
      </div>
    </section>
  );
}
