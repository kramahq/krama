import type { PermissionRequest } from '@kramahq/contract';
import { Badge, Card } from '@/components/ui/primitives';
import { cn } from '@/lib/cn';

const groups = [
  ['Tools', ['mcp_server', 'tool']],
  ['Filesystem access', ['workspace']],
  ['Secret references', ['secret_ref']],
  ['Memory scopes', ['memory_scope']],
  ['Scripts', ['script_execution']],
  ['Sources and external hosts', ['network']],
] as const;

const RISK: Record<PermissionRequest['risk'], { label: string; tone: 'warn' | 'neutral' }> = {
  high: { label: 'High risk', tone: 'warn' },
  medium: { label: 'Medium risk', tone: 'neutral' },
  low: { label: 'Low risk', tone: 'neutral' },
};
const ORDER: Record<PermissionRequest['risk'], number> = { high: 0, medium: 1, low: 2 };

/**
 * What a pack or an agent asks to use, grouped by kind, the riskiest first in each group. With `onChange` every row is
 * a checkbox a person ticks to allow it; without, the list is read-only.
 */
export function Permissions({
  permissions,
  granted,
  onChange,
  inset,
}: {
  permissions: PermissionRequest[];
  granted?: string[];
  onChange?: (ids: string[]) => void;
  /** Inside another card (the review): a bordered list instead of a card, so a card never sits in a card. */
  inset?: boolean;
}) {
  return (
    <div className="flex flex-col gap-4">
      {groups.map(([title, kinds]) => {
        const items = permissions
          .filter((p) => (kinds as readonly string[]).includes(p.kind))
          .sort((a, b) => ORDER[a.risk] - ORDER[b.risk]);
        if (!items.length) return null;
        return (
          <section key={title} className="flex flex-col gap-2">
            <h3 className="label m-0">{title}</h3>
            <Card
              className={cn(
                'flex flex-col divide-y divide-line overflow-hidden',
                inset && 'rounded-control bg-transparent',
              )}
            >
              {items.map((p) => {
                const risk = RISK[p.risk];
                return (
                  <label
                    key={p.id}
                    className={cn(
                      'flex items-start gap-3 p-3',
                      onChange && 'cursor-pointer transition-colors duration-150 hover:bg-hover',
                    )}
                  >
                    {onChange && (
                      <input
                        type="checkbox"
                        className="mt-1 shrink-0"
                        checked={granted?.includes(p.id) ?? false}
                        onChange={(e) =>
                          onChange(
                            e.target.checked
                              ? [...(granted ?? []), p.id]
                              : (granted ?? []).filter((id) => id !== p.id),
                          )
                        }
                        aria-label={`Allow ${p.subject} (${p.kind})`}
                      />
                    )}
                    <span className="flex min-w-0 flex-1 flex-col gap-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="measured text-[13px] break-all">{p.subject}</span>
                        <Badge tone={risk.tone}>{risk.label}</Badge>
                      </span>
                      {p.access && (
                        <span className="text-[13px] break-words text-ink2">{p.access}</span>
                      )}
                      {p.reason && (
                        <span className="text-[13px] break-words text-ink2">{p.reason}</span>
                      )}
                      <span className="text-[13px] text-ink3">Requested by {p.requestedBy}</span>
                    </span>
                  </label>
                );
              })}
            </Card>
          </section>
        );
      })}
      {permissions.length === 0 && (
        <p className="m-0 text-sm text-ink3">No additional permissions are declared</p>
      )}
    </div>
  );
}
