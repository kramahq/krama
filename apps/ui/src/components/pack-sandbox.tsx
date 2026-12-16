import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PackSandbox, PackSandboxSetting } from '@kramahq/contract';
import { useState } from 'react';
import { api } from '@/api/client';
import { Button, Card, Notice } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';

const OPTIONS: { value: PackSandboxSetting; label: string; text: string }[] = [
  {
    value: 'auto',
    label: 'Automatic (recommended)',
    text: 'Agents are kept in their run’s folder on a computer, and left free in a hosted sandbox made for the run.',
  },
  {
    value: 'on',
    label: 'On',
    text: 'Agents can change files only in their run’s folder, wherever they run.',
  },
  {
    value: 'off',
    label: 'Off',
    text: 'Agents can use git, gh, npm and anything else on the computer they run on, with your logins.',
  },
];

const PLACES: Record<PackSandbox['resolves'][number]['where'], string> = {
  this_server: 'On the computer Krama runs on',
  hosted_run: 'In a hosted sandbox made for one run',
  hosted_shared: 'In a hosted sandbox shared by several runs',
  remote_runner: 'On somebody’s attached computer',
};

export const OFF_WARNING =
  'Without the sandbox, agents of this pack can use this computer and your logins like you can: read and change your files, and push, publish or delete as you.';

/**
 * Whether the pack's agents are sandboxed. The first thing anybody reads is three choices with a sentence each; what
 * the choice comes to in each place agents can run is behind a disclosure, for administrators.
 */
export function PackSandboxCard({ packId }: { packId: string }) {
  const key = ['pack-sandbox', packId];
  const qc = useQueryClient();
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  const view = useQuery({
    queryKey: key,
    queryFn: () => api.api.getPackSandbox({ params: { id: packId as `pack_${string}` } }),
    retry: false,
  });
  const save = useMutation({
    mutationFn: (setting: PackSandboxSetting) =>
      api.api.setPackSandbox({ params: { id: packId as `pack_${string}` }, body: { setting } }),
    onSuccess: (data) => {
      qc.setQueryData(key, data);
      setAsking(false);
      toast.ok('Sandbox saved', 'It applies to runs started from now on');
    },
    onError: (e) => toast.error('Could not save the change', e.message),
  });
  const s = view.data;
  if (!s) return null;

  const choose = (value: PackSandboxSetting) => {
    if (value === s.setting) return setAsking(false);
    if (value === 'off') return setAsking(true);
    setAsking(false);
    save.mutate(value);
  };
  return (
    <Card aria-label="Sandbox" className="flex flex-col gap-3 p-4">
      <h2 className="label m-0">Sandbox</h2>
      <fieldset
        className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0"
        disabled={!s.canChange || save.isPending}
        aria-label="Sandbox for this pack’s agents"
      >
        {OPTIONS.map((o) => (
          <label
            key={o.value}
            className="flex cursor-pointer items-start gap-3 rounded-control border border-line2 p-3 transition-colors duration-150 hover:bg-hover has-[:checked]:border-ink has-[:checked]:bg-hover has-[:disabled]:cursor-default"
          >
            <input
              type="radio"
              name={`sandbox-${packId}`}
              className="mt-0.5 shrink-0"
              value={o.value}
              checked={(asking ? 'off' : s.setting) === o.value}
              onChange={() => choose(o.value)}
              aria-describedby={`sandbox-${packId}-${o.value}`}
            />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm font-medium">{o.label}</span>
              <span id={`sandbox-${packId}-${o.value}`} className="text-[13px] text-ink2">
                {o.text}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      {asking && (
        <div className="flex flex-col gap-3 rounded-card border border-bad/35 bg-bad/8 p-3">
          <p className="m-0 text-[13px] text-ink" role="alert">
            {OFF_WARNING}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="danger"
              size="sm"
              busy={save.isPending}
              onClick={() => save.mutate('off')}
            >
              Turn the sandbox off
            </Button>
            <Button size="sm" disabled={save.isPending} onClick={() => setAsking(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {!asking && s.setting === 'off' && <Notice tone="warn">{OFF_WARNING}</Notice>}
      {!s.canChange && (
        <p className="m-0 text-[13px] text-ink3">An administrator can change this.</p>
      )}
      <details>
        <summary className="cursor-pointer text-sm font-medium">
          What this means where agents run
        </summary>
        <div className="flex flex-col gap-2 pt-2 text-[13px] text-ink2">
          <dl className="m-0 flex flex-col gap-2">
            {s.resolves.map((r) => (
              <div key={r.where}>
                <dt className="text-ink">
                  {PLACES[r.where]}: {r.sandboxed ? 'sandboxed' : 'not sandboxed'}
                </dt>
                <dd className="m-0">{r.reason}</dd>
              </div>
            ))}
          </dl>
          <p className="m-0">
            A change applies to runs started afterwards; a run keeps what it started with. Nothing
            in the pack can change this, and neither can an update of the pack.
            {s.updatedAt && ` Last changed ${new Date(s.updatedAt).toLocaleString('en-GB')}.`}
          </p>
        </div>
      </details>
    </Card>
  );
}
