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
import { Button, IconButton } from '@/components/ui/primitives';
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
    <span className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-control border border-line bg-panel text-ink3">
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
    <li className="flex items-center gap-3 px-3 py-2">
      <Thumb row={row} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-baseline gap-2 text-sm">
          <span className="truncate font-medium" title={name}>
            {middleTruncate(name)}
          </span>
          <span className="measured shrink-0 text-[13px] text-ink3">
            {formatBytes(row.file.size)}
          </span>
        </div>
        {row.status === 'uploading' && (
          <div className="flex items-center gap-2 text-[13px] text-ink3">
            <div
              role="progressbar"
              aria-label={`Uploading ${name}`}
              className="h-1.5 w-24 overflow-hidden rounded-full bg-hover"
            >
              {/* How far an upload has got is not reported, so the bar only marks it as under way. */}
              <div className="h-full w-full -translate-x-1/2 rounded-full bg-info" />
            </div>
            Uploading…
          </div>
        )}
        {row.status === 'done' && (
          <div className="flex items-center gap-1 text-[13px] text-ok">
            <CheckCircle2 className="size-3.5" aria-hidden /> Attached
          </div>
        )}
        {row.status === 'failed' && (
          <div role="alert" className="text-[13px] text-bad">
            Upload failed: {row.error}
          </div>
        )}
      </div>
      {row.status === 'failed' && (
        <Button size="sm" onClick={onRetry} aria-label={`Retry ${name}`}>
          <RotateCcw className="size-3.5" aria-hidden /> Retry
        </Button>
      )}
      <IconButton label={`Remove ${name}`} onClick={onRemove}>
        <X />
      </IconButton>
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
      <h2 id="attach-title" className="label m-0">
        Attach files
      </h2>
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
          'flex flex-col gap-3 rounded-card border border-dashed p-4 transition-colors duration-150 sm:flex-row sm:items-center',
          over ? 'border-ink bg-hover' : 'border-line2 bg-panel',
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <Paperclip className="size-5 shrink-0 text-ink3" aria-hidden />
          <span className="min-w-0 text-sm text-ink2">
            Drop files here, or paste an image into the request.
          </span>
        </div>
        <Button
          onClick={() => input.current?.click()}
          aria-describedby="attach-help"
          className="max-sm:w-full"
        >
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
      <p id="attach-help" className="m-0 text-[13px] text-ink3">
        The team can read these files. Images, documents, audio and video up to{' '}
        {formatBytes(maxBytes)}.
      </p>
      {notices.length > 0 && (
        <ul role="alert" className="m-0 flex list-none flex-col gap-0.5 p-0 text-[13px] text-bad">
          {notices.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      )}
      {serverError && (
        <p role="alert" className="m-0 text-[13px] text-bad">
          {serverError}
        </p>
      )}
      {rows.length > 0 && (
        <ul
          aria-label="Attached files"
          className="m-0 flex list-none flex-col divide-y divide-line rounded-card border border-line p-0"
        >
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
