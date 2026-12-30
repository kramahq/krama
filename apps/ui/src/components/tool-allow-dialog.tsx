import type { Tool } from '@kramahq/contract';
import type { ReactNode } from 'react';
import { Dialog } from '@/components/ui/overlay';
import { Button } from '@/components/ui/primitives';
import { RISK, RUNS, listWords } from '@/lib/tool-words';

/** What an administrator agrees to, put in front of them before a tool is allowed. */
export function ToolAllowDialog({
  tool,
  open,
  busy,
  onCancel,
  onConfirm,
}: {
  tool: Tool;
  open: boolean;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const risk = RISK[tool.risk];
  const hosts = [...tool.needs.hosts, ...(tool.update?.newHosts ?? [])].filter(
    (h, i, all) => all.indexOf(h) === i,
  );
  const secrets = [
    ...tool.needs.secrets.map((s) => s.variable),
    ...(tool.update?.newSecrets ?? []),
  ].filter((s, i, all) => all.indexOf(s) === i);
  const row = (label: string, body: ReactNode) => (
    <div className="flex flex-col gap-0.5">
      <dt className="label">{label}</dt>
      <dd className="m-0 text-sm break-words text-ink">{body}</dd>
    </div>
  );
  return (
    <Dialog
      open={open}
      onClose={onCancel}
      title={`Allow ${tool.name}?`}
      footer={
        <>
          <Button onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} onClick={onConfirm}>
            Allow tool
          </Button>
        </>
      }
    >
      <dl className="m-0 flex flex-col gap-3 pb-2">
        {row(
          'What it can do',
          <>
            {risk.sentence}
            {tool.riskNote && <> {tool.riskNote}</>}
            {tool.update?.riskRaised && <> It can do more than before.</>}
          </>,
        )}
        {row(
          'What it reaches',
          <>
            {hosts.length > 0 && <span className="measured break-all">{hosts.join(', ')}</span>}
            {hosts.length > 0 && tool.needs.anyHost && <br />}
            {tool.needs.anyHost && 'Any website the agent sends it to'}
            {hosts.length === 0 && !tool.needs.anyHost && 'Nothing over the network'}
          </>,
        )}
        {row(
          'What it needs',
          secrets.length > 0 ? (
            <span className="measured break-all">{listWords(secrets)}</span>
          ) : (
            'No key or password'
          ),
        )}
        {row('Where it runs', RUNS[tool.runs])}
        {row(
          'Version',
          <span className="measured break-all">{tool.update?.version ?? tool.version}</span>,
        )}
      </dl>
      <p className="m-0 pb-2 text-[13px] text-ink3">
        This version is kept. A newer one is never taken without being allowed again.
      </p>
    </Dialog>
  );
}
