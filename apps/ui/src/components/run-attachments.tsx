import type { Artifact } from '@kramahq/contract';
import { Download, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useArtifact } from '@/api/queries';
import { KIND_ICON } from '@/components/attach-files';
import { useModal } from '@/components/ui/overlay';
import { Button, Card, IconButton, Skeleton } from '@/components/ui/primitives';
import {
  THUMBNAIL_MAX_BYTES,
  fetchArtifactBlob,
  fileKind,
  formatBytes,
  isPassiveImage,
  middleTruncate,
  saveBlob,
} from '@/lib/attachments';
import { pluralise } from '@/lib/format';
import { useToast } from '@/components/ui/toast';

/** An authenticated image as an object URL, given back when the component goes. Only for the image types we allow. */
function useImageUrl(art: Artifact | undefined): string | undefined {
  const [url, setUrl] = useState<string | undefined>(undefined);
  const id = art?.id;
  const show = !!art && isPassiveImage(art.mediaType) && art.size <= THUMBNAIL_MAX_BYTES;
  useEffect(() => {
    if (!show || !id) return;
    const ctl = new AbortController();
    let made: string | undefined;
    fetchArtifactBlob(id, ctl.signal).then(
      (blob) => {
        if (ctl.signal.aborted) return;
        made = URL.createObjectURL(blob);
        setUrl(made);
      },
      // No thumbnail is no harm: the icon stays and Download still works.
      () => undefined,
    );
    return () => {
      ctl.abort();
      if (made) URL.revokeObjectURL(made);
      setUrl(undefined);
    };
  }, [show, id]);
  return url;
}

function download(art: Artifact, toast: ReturnType<typeof useToast>) {
  fetchArtifactBlob(art.id).then(
    (blob) => saveBlob(blob, art.name),
    (e: Error) => toast.error('Could not download the file', e.message),
  );
}

/** One image over the page. Escape closes it, Tab stays inside, and focus goes back to the thumbnail that opened it. */
function Lightbox({ url, name, onClose }: { url: string; name: string; onClose: () => void }) {
  const panel = useModal<HTMLDivElement>(true, onClose);
  return createPortal(
    <div className="fixed inset-0 z-50 grid place-items-center p-4 sm:p-6">
      <div className="absolute inset-0 animate-fade bg-scrim" onClick={onClose} aria-hidden />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={name}
        tabIndex={-1}
        className="relative flex max-h-full max-w-full animate-pop flex-col items-end gap-2 outline-none"
      >
        <IconButton label="Close preview" variant="secondary" onClick={onClose} data-autofocus>
          <X />
        </IconButton>
        <img
          src={url}
          alt={name}
          className="max-h-[80vh] max-w-full rounded-card border border-line bg-raised object-contain"
        />
      </div>
    </div>,
    document.body,
  );
}

function FileThumb({
  art,
  url,
  onOpen,
  size = 'size-12',
}: {
  art: Artifact;
  url: string | undefined;
  onOpen?: () => void;
  size?: string;
}) {
  const Icon = KIND_ICON[fileKind(art.mediaType)];
  const inner = url ? (
    <img src={url} alt="" className="size-full object-cover" />
  ) : (
    <Icon className="size-1/2" aria-hidden />
  );
  const box = `grid ${size} shrink-0 place-items-center overflow-hidden rounded-md border border-line bg-panel text-ink3`;
  return onOpen && url ? (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`Open ${art.name}`}
      className={`${box} cursor-zoom-in`}
    >
      {inner}
    </button>
  ) : (
    <span className={box}>{inner}</span>
  );
}

function AttachedRow({ id }: { id: string }) {
  const art = useArtifact(id);
  const toast = useToast();
  const url = useImageUrl(art.data);
  const [open, setOpen] = useState(false);
  if (art.isLoading)
    return (
      <li className="flex items-center gap-3 px-3 py-2.5">
        <Skeleton className="size-10" />
        <Skeleton className="h-4 flex-1" />
      </li>
    );
  if (art.isError || !art.data)
    return (
      <li className="px-3 py-3 text-[13px] text-ink3">
        A file could not be loaded: {art.error?.message ?? id}
      </li>
    );
  const a = art.data;
  return (
    <li className="flex items-center gap-3 px-3 py-2.5">
      <FileThumb art={a} url={url} onOpen={() => setOpen(true)} size="size-10" />
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="truncate text-sm font-medium" title={a.name}>
          {middleTruncate(a.name, 40)}
        </div>
        <div className="measured text-xs text-ink3">{formatBytes(a.size)}</div>
      </div>
      <Button size="sm" onClick={() => download(a, toast)} aria-label={`Download ${a.name}`}>
        <Download className="size-3.5" aria-hidden /> Download
      </Button>
      {open && url && <Lightbox url={url} name={a.name} onClose={() => setOpen(false)} />}
    </li>
  );
}

/** The files a person attached when the run was started. Nothing is shown when there were none. */
export function AttachedFiles({ ids }: { ids: readonly string[] | undefined }) {
  if (!ids?.length) return null;
  return (
    <Card className="flex flex-col overflow-hidden">
      <div className="label px-4 pt-4 pb-1">Attached files</div>
      <ul className="m-0 flex list-none flex-col divide-y divide-line p-0 pb-1">
        {ids.map((id) => (
          <AttachedRow key={id} id={id} />
        ))}
      </ul>
    </Card>
  );
}

function MiniChip({ id }: { id: string }) {
  const art = useArtifact(id);
  const url = useImageUrl(art.data);
  const Icon = KIND_ICON[fileKind(art.data?.mediaType)];
  return (
    <span
      title={art.data?.name}
      className="grid size-5 place-items-center overflow-hidden rounded-md border border-line bg-panel text-ink3"
    >
      {url ? (
        <img src={url} alt="" className="size-full object-cover" />
      ) : (
        <Icon className="size-3" aria-hidden />
      )}
    </span>
  );
}

/** Under the caption in the Live view: how many files came with the request, and a way to see them. */
export function AttachmentStrip({
  ids,
  onShow,
}: {
  ids: readonly string[] | undefined;
  onShow: () => void;
}) {
  if (!ids?.length) return null;
  return (
    <button
      type="button"
      onClick={onShow}
      className="inline-flex min-h-8 w-fit items-center gap-2 rounded-md px-1 text-[13px] text-ink3 transition-colors duration-150 hover:text-ink pointer-coarse:min-h-10"
    >
      <span className="flex items-center gap-1" aria-hidden>
        {ids.slice(0, 5).map((id) => (
          <MiniChip key={id} id={id} />
        ))}
      </span>
      {pluralise(ids.length, 'attached file')}
    </button>
  );
}
