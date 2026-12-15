import {
  CheckCircle2,
  File as FileIcon,
  FileAudio,
  FileText,
  FileVideo,
  ImageIcon,
  Paperclip,
  RotateCcw,
  X,
} from 'lucide-react';
import { useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { Button } from '@/components/ui/primitives';
import { cn } from '@/lib/cn';
import { fileKind, formatBytes, middleTruncate, type FileKind } from '@/lib/attachments';
import type { AttachRow } from '@/lib/use-attachments';

export const KIND_ICON: Record<FileKind, typeof FileIcon> = {
  image: ImageIcon,
  audio: FileAudio,
  video: FileVideo,
  document: FileText,
  other: FileIcon,
};

/** A row's thumbnail: the local image when there is one, else an icon for the kind of file. */
function Thumb({ row }: { row: AttachRow }) {
  const Icon = KIND_ICON[fileKind(row.file.type)];
  return (
    <span className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-md border border-line bg-panel text-ink3">
      {row.preview ? (
        <img src={row.preview} alt="" className="size-full object-cover" />
      ) : (
        <Icon className="size-5" aria-hidden />
      )}
    </span>
  );
}

function Row({
  row,
  onRemove,
  onRetry,
}: {
  row: AttachRow;
  onRemove: () => void;
  onRetry: () => void;
}) {
  const name = row.file.name;
  return (
    <li className="flex items-center gap-3 rounded-lg border border-line2 bg-raised p-2">
      <Thumb row={row} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2 text-sm">
          <span className="font-medium" title={name}>
            {middleTruncate(name)}
          </span>
          <span className="shrink-0 text-xs text-ink3">{formatBytes(row.file.size)}</span>
        </div>
        {row.status === 'uploading' && (
          <div className="mt-1.5 flex items-center gap-2 text-xs text-ink3">
            <div
              role="progressbar"
              aria-label={`Uploading ${name}`}
              className="h-1 w-24 overflow-hidden rounded-full bg-hover"
            >
              <div className="h-full w-1/2 animate-pulse rounded-full bg-ink3" />
            </div>
            Uploading…
          </div>
        )}
        {row.status === 'done' && (
          <div className="mt-0.5 flex items-center gap-1 text-xs text-ok">
            <CheckCircle2 className="size-3.5" aria-hidden /> Attached
          </div>
        )}
        {row.status === 'failed' && (
          <div role="alert" className="mt-0.5 text-xs text-bad">
            Upload failed: {row.error}
          </div>
        )}
      </div>
      {row.status === 'failed' && (
        <Button size="sm" onClick={onRetry} aria-label={`Retry ${name}`}>
          <RotateCcw className="size-3.5" aria-hidden /> Retry
        </Button>
      )}
      <Button size="sm" variant="ghost" onClick={onRemove} aria-label={`Remove ${name}`}>
        <X className="size-4" aria-hidden />
      </Button>
    </li>
  );
}

/** Drop zone, picker and the list of what is attached. Files upload as they are added (see useAttachments). */
export function AttachFiles({
  rows,
  notices,
  serverError,
  maxBytes,
  onAdd,
  onRemove,
  onRetry,
}: {
  rows: readonly AttachRow[];
  notices: readonly string[];
  /** The server's own complaint about the attachments, from a refused run. */
  serverError?: string | undefined;
  maxBytes: number;
  onAdd: (files: File[]) => void;
  onRemove: (uid: number) => void;
  onRetry: (uid: number) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);

  const pick = (e: ChangeEvent<HTMLInputElement>) => {
    onAdd(Array.from(e.target.files ?? []));
    // So choosing the same file again still fires a change.
    e.target.value = '';
  };
  const drop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    onAdd(Array.from(e.dataTransfer.files));
  };

  return (
    <section aria-labelledby="attach-title" className="flex flex-col gap-2">
      <span id="attach-title" className="text-sm font-medium">
        Attach files
      </span>
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
        }}
        onDrop={drop}
        data-testid="attach-zone"
        className={cn(
          'flex flex-wrap items-center gap-3 rounded-card border border-dashed p-3.5 transition-colors',
          over ? 'border-ink bg-hover' : 'border-line2 bg-panel',
        )}
      >
        <Paperclip className="size-5 shrink-0 text-ink3" aria-hidden />
        <span className="min-w-0 flex-1 text-sm text-ink2">
          Drop files here, or paste an image into the request.
        </span>
        <Button onClick={() => input.current?.click()} aria-describedby="attach-help">
          Choose files
        </Button>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          aria-label="Choose files to attach"
          onChange={pick}
          data-testid="attach-input"
        />
      </div>
      <p id="attach-help" className="m-0 text-xs text-ink3">
        The team can read these files. Images, documents, audio and video up to{' '}
        {formatBytes(maxBytes)}.
      </p>
      {notices.length > 0 && (
        <ul role="alert" className="m-0 flex list-none flex-col gap-0.5 p-0 text-xs text-bad">
          {notices.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      )}
      {serverError && (
        <p role="alert" className="m-0 text-xs text-bad">
          {serverError}
        </p>
      )}
      {rows.length > 0 && (
        <ul aria-label="Attached files" className="m-0 flex list-none flex-col gap-1.5 p-0">
          {rows.map((r) => (
            <Row
              key={r.uid}
              row={r}
              onRemove={() => onRemove(r.uid)}
              onRetry={() => onRetry(r.uid)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
