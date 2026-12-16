import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import {
  restoreVersion,
  useCatalogVersions,
  useRefreshLibrary,
  type CatalogKind,
  type CatalogVersion,
} from '@/api/catalog';
import { ConfirmDialog } from '@/components/ui/overlay';
import { Badge, Button, Card, Notice, Skeleton } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';

const label = (v: CatalogVersion) => v.version ?? v.sha.slice(0, 12);
/** `update_available` and friends, said as words: "Update available". */
const sentence = (action: string) => {
  const words = action.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Every version this item has had here, newest first, with a way back to an earlier one for an administrator. */
export function VersionHistory({
  kind,
  id,
  canManage,
}: {
  kind: CatalogKind;
  id: string;
  canManage: boolean;
}) {
  const versions = useCatalogVersions(kind, id, true);
  const [selected, setSelected] = useState<CatalogVersion>();
  const refresh = useRefreshLibrary();
  const toast = useToast();
  const restore = useMutation({
    mutationFn: (v: CatalogVersion) => restoreVersion(kind, id, v),
    onSuccess: async (_, v) => {
      await refresh();
      setSelected(undefined);
      toast.ok('Previous version restored', `${label(v)} is the current version now`);
    },
  });
  return (
    <Card className="flex flex-col gap-3 p-4">
      <h2 className="label m-0">Version history</h2>
      {versions.isLoading ? (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-8" />
          <Skeleton className="h-8" />
        </div>
      ) : versions.isError ? (
        <Notice
          tone="bad"
          title="The history did not load"
          action={
            <Button size="sm" onClick={() => void versions.refetch()}>
              Retry history
            </Button>
          }
        >
          {versions.error.message}
        </Notice>
      ) : !versions.data?.length ? (
        <p className="m-0 text-[13px] text-ink3">No installed history is available</p>
      ) : (
        <ol className="m-0 flex list-none flex-col p-0">
          {versions.data.map((v, i) => (
            <li
              key={`${v.sha}-${i}`}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line py-2 first:border-0"
            >
              <span className="measured text-sm" title={v.sha}>
                {label(v)}
              </span>
              {v.current && <Badge tone="ok">Current</Badge>}
              <Badge>{sentence(v.action)}</Badge>
              <span className="text-[13px] text-ink3">
                {new Date(v.at).toLocaleString()}
                {v.by && `, by ${v.by}`}
              </span>
              {!v.current && canManage && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="ml-auto"
                  disabled={restore.isPending}
                  onClick={() => {
                    restore.reset();
                    setSelected(v);
                  }}
                  aria-label={`Restore ${label(v)}`}
                >
                  Restore
                </Button>
              )}
            </li>
          ))}
        </ol>
      )}
      <ConfirmDialog
        open={!!selected}
        tone="primary"
        title={`Restore ${selected ? label(selected) : ''}?`}
        confirmLabel="Confirm restore"
        cancelLabel="Cancel restore"
        busy={restore.isPending}
        onConfirm={() => selected && restore.mutate(selected)}
        onCancel={() => {
          if (!restore.isPending) setSelected(undefined);
        }}
      >
        <div className="flex flex-col gap-3">
          <p className="m-0">
            Restore {selected ? label(selected) : ''} and the permissions recorded with it? Active
            runs may prevent this change.
          </p>
          {restore.isError && <Notice tone="bad">{restore.error.message}</Notice>}
        </div>
      </ConfirmDialog>
    </Card>
  );
}
