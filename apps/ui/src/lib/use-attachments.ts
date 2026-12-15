import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/api/client';
import { fileKey, isPassiveImage, refusal, type AttachLimits } from './attachments';

export interface AttachRow {
  uid: number;
  file: File;
  status: 'uploading' | 'done' | 'failed';
  artifactId?: string;
  error?: string;
  /** A local object URL for an image's thumbnail. Revoked when the row goes. */
  preview?: string;
}

/**
 * The files attached to a form. Each one uploads as soon as it is chosen, so the run only has to name ids.
 * Rows survive for as long as the page does; leaving it aborts what is still uploading.
 */
export function useAttachments(limits: AttachLimits | undefined) {
  const [rows, setRows] = useState<AttachRow[]>([]);
  const [notices, setNotices] = useState<string[]>([]);
  const rowsRef = useRef<AttachRow[]>([]);
  const uploads = useRef(new Map<number, AbortController>());
  const next = useRef(1);

  const commit = useCallback((fn: (r: AttachRow[]) => AttachRow[]) => {
    rowsRef.current = fn(rowsRef.current);
    setRows(rowsRef.current);
  }, []);
  const patch = useCallback(
    (uid: number, p: Partial<AttachRow>) =>
      commit((r) => r.map((x) => (x.uid === uid ? { ...x, ...p } : x))),
    [commit],
  );

  const start = useCallback(
    (row: AttachRow) => {
      const ctl = new AbortController();
      uploads.current.set(row.uid, ctl);
      api.artifacts
        .upload(row.file, {
          filename: row.file.name,
          ...(row.file.type ? { mediaType: row.file.type } : {}),
          signal: ctl.signal,
        })
        .then(
          (art) => {
            if (!ctl.signal.aborted) patch(row.uid, { status: 'done', artifactId: art.id });
          },
          (e: unknown) => {
            if (ctl.signal.aborted) return;
            patch(row.uid, {
              status: 'failed',
              error: e instanceof Error ? e.message : 'The upload failed.',
            });
          },
        )
        .finally(() => {
          if (uploads.current.get(row.uid) === ctl) uploads.current.delete(row.uid);
        });
    },
    [patch],
  );

  const add = useCallback(
    (files: readonly File[]) => {
      if (!limits) return;
      const problems: string[] = [];
      const added: AttachRow[] = [];
      // Failed rows are never sent, so they do not count against the limits.
      let kept = rowsRef.current.filter((r) => r.status !== 'failed');
      const seen = new Set(rowsRef.current.map((r) => fileKey(r.file)));
      for (const file of files) {
        if (seen.has(fileKey(file))) continue;
        const why = refusal(file, limits, {
          count: kept.length,
          total: kept.reduce((n, r) => n + r.file.size, 0),
        });
        if (why) {
          problems.push(why);
          continue;
        }
        seen.add(fileKey(file));
        const row: AttachRow = {
          uid: next.current++,
          file,
          status: 'uploading',
          ...(isPassiveImage(file.type) ? { preview: URL.createObjectURL(file) } : {}),
        };
        kept = [...kept, row];
        added.push(row);
      }
      setNotices(problems);
      if (added.length === 0) return;
      commit((r) => [...r, ...added]);
      added.forEach(start);
    },
    [limits, commit, start],
  );

  const remove = useCallback(
    (uid: number) => {
      uploads.current.get(uid)?.abort();
      uploads.current.delete(uid);
      const row = rowsRef.current.find((r) => r.uid === uid);
      if (row?.preview) URL.revokeObjectURL(row.preview);
      commit((r) => r.filter((x) => x.uid !== uid));
    },
    [commit],
  );

  const retry = useCallback(
    (uid: number) => {
      const row = rowsRef.current.find((r) => r.uid === uid);
      if (!row || row.status !== 'failed') return;
      const { error: _drop, ...rest } = row;
      void _drop;
      const fresh: AttachRow = { ...rest, status: 'uploading' };
      commit((r) => r.map((x) => (x.uid === uid ? fresh : x)));
      start(fresh);
    },
    [commit, start],
  );

  // Leaving the page: stop what is in flight and give the thumbnails back.
  useEffect(() => {
    const live = uploads.current;
    return () => {
      live.forEach((c) => c.abort());
      live.clear();
      rowsRef.current.forEach((r) => r.preview && URL.revokeObjectURL(r.preview));
    };
  }, []);

  return {
    rows,
    notices,
    add,
    remove,
    retry,
    dismissNotices: () => setNotices([]),
    uploading: rows.some((r) => r.status === 'uploading'),
    /** What the run is started with: finished uploads, in the order shown. */
    ids: rows.flatMap((r) => (r.status === 'done' && r.artifactId ? [r.artifactId] : [])),
  };
}
