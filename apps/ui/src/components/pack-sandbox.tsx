import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PackSandbox, PackSandboxSetting } from '@kramahq/contract';
import { useState } from 'react';
import { api } from '@/api/client';
import { Button, Card } from '@/components/ui/primitives';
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
      toast.ok('Saved. It applies to runs started from now on.');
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
    <Card className="p-4" aria-label="Sandbox">
      <h2 className="mb-3 font-serif text-xl font-normal">Sandbox</h2>
      <fieldset
        className="m-0 space-y-2.5 border-0 p-0"
        disabled={!s.canChange || save.isPending}
        aria-label="Sandbox for this pack’s agents"
      >
        {OPTIONS.map((o) => (
          <label key={o.value} className="flex items-start gap-2.5 text-sm">
            <input
              type="radio"
              name={`sandbox-${packId}`}
              className="mt-1"
              value={o.value}
              checked={(asking ? 'off' : s.setting) === o.value}
              onChange={() => choose(o.value)}
              aria-describedby={`sandbox-${packId}-${o.value}`}
            />
            <span>
              {o.label}
              <span id={`sandbox-${packId}-${o.value}`} className="block text-xs text-ink3">
                {o.text}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      {asking && (
        <div className="mt-3 rounded-lg border border-bad/25 p-3">
          <p className="m-0 text-sm text-bad" role="alert">
            {OFF_WARNING}
          </p>
          <div className="mt-2 flex gap-2">
            <Button variant="danger" busy={save.isPending} onClick={() => save.mutate('off')}>
              Turn the sandbox off
            </Button>
            <Button disabled={save.isPending} onClick={() => setAsking(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {!asking && s.setting === 'off' && <p className="m-0 mt-3 text-sm text-bad">{OFF_WARNING}</p>}
      {!s.canChange && (
        <p className="m-0 mt-3 text-xs text-ink3">An administrator can change this.</p>
      )}
      <details className="mt-3 text-xs text-ink3">
        <summary className="cursor-pointer">What this means where agents run</summary>
        <dl className="m-0 mt-2 space-y-2">
          {s.resolves.map((r) => (
            <div key={r.where}>
              <dt className="text-ink2">
                {PLACES[r.where]}: {r.sandboxed ? 'sandboxed' : 'not sandboxed'}
              </dt>
              <dd className="m-0">{r.reason}</dd>
            </div>
          ))}
        </dl>
        <p className="m-0 mt-2">
          A change applies to runs started afterwards; a run keeps what it started with. Nothing in
          the pack can change this, and neither can an update of the pack.
          {s.updatedAt && ` Last changed ${new Date(s.updatedAt).toLocaleString('en-GB')}.`}
        </p>
      </details>
    </Card>
  );
}
