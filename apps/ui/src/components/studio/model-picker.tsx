import { Link } from '@tanstack/react-router';
import { RefreshCw } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useBackendModels, useRefreshBackendModels } from '@/api/queries';
import { useToast } from '@/components/ui/toast';
import { Button } from '@/components/ui/primitives';
import { Select } from '@/components/ui/select';
import { autoLabel, canAskAgain, isAuto, isListed, modelLabel, modelsNote } from '@/lib/models';

const OTHER = '\u0000other';

/**
 * The model of an agent: the ones its provider lists now, `auto` first, and any other by name. The list comes from the
 * machine the agent runs on, so it is never out of date with the provider, and says why when there is none.
 */
export function ModelPicker({
  backend,
  model,
  onChoose,
  children,
}: {
  backend: { id: string; label: string; models: readonly string[] };
  /** The model the agent has. Empty: none is set. */
  model: string;
  onChoose: (model: string) => void;
  /** The field for the name of a model that is not listed. */
  children: ReactNode;
}) {
  const toast = useToast();
  const { data, isPending } = useBackendModels(backend.id);
  const refresh = useRefreshBackendModels(backend.id);
  const [other, setOther] = useState(false);

  // Until the answer is here, what the server knew without asking.
  const auto = data ? !!data.auto : backend.models.includes('auto');
  const options = data
    ? data.models.map((m) => ({ id: m.id, label: modelLabel(m, data) }))
    : backend.models.filter((id) => !isAuto(id)).map((id) => ({ id, label: id }));
  const value = auto && isAuto(model) ? 'auto' : model;
  const inList = value === 'auto' ? auto : options.some((o) => o.id === value);
  const note = data && modelsNote(data, backend.label);

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Select
        aria-label="Model"
        value={other ? OTHER : value}
        onChange={(e) => {
          setOther(e.target.value === OTHER);
          if (e.target.value !== OTHER) onChoose(e.target.value);
        }}
        className="w-full"
      >
        {!auto && !model && <option value="">Its default model</option>}
        {auto && <option value="auto">{autoLabel(data, backend.label)}</option>}
        {value && !inList && (
          <option value={value}>
            {data?.source === 'provider' && !isListed(data, value)
              ? `${value} (not in the list of ${backend.label})`
              : value}
          </option>
        )}
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
        <option value={OTHER}>Another model…</option>
      </Select>
      {other && children}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-ink2">
        <span aria-live="polite" className="min-w-0">
          {isPending || refresh.isPending ? `Asking ${backend.label} for its models…` : note?.text}
        </span>
        {!refresh.isPending && note?.fixable && (
          <Link to="/health" search={{ agent: backend.id }}>
            Open System health
          </Link>
        )}
        {data && canAskAgain(data) && (
          <Button
            size="sm"
            variant="ghost"
            busy={refresh.isPending}
            aria-label={`Ask ${backend.label} for its models again`}
            onClick={() =>
              refresh.mutate(undefined, {
                onError: (e) => toast.error('The models could not be asked for', e.message),
              })
            }
          >
            {!refresh.isPending && <RefreshCw className="size-3.5" aria-hidden />}
            Refresh
          </Button>
        )}
      </div>
    </div>
  );
}
