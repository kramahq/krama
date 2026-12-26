import type { PolicyFile } from './local-policy.js';
import type { ApprovedBundle, PendingConsent } from './consent.js';

/**
 * Words for people, for the `krama runner` commands and anything else that shows the local policy and consent. Two
 * levels (AGENTS.md): `plain` for the person at the machine (short, no jargon, what to do next), `full` for an
 * administrator (digests, sources, every setting). Both are built from the runner's own records, never from what
 * the server sent with a request.
 */
export type Detail = 'plain' | 'full';

const list = (items: readonly string[], none: string): string =>
  items.length ? items.join(', ') : none;

const sourceText = (s: PendingConsent['source']): string | undefined => {
  if (!s) return undefined;
  if (s.type === 'git') return `git ${s.url ?? '(no address)'}${s.ref ? ` at ${s.ref}` : ''}`;
  if (s.type === 'pack') return `pack ${s.name ?? ''}`.trim();
  return `local${s.name ? ` (${s.name})` : ''}`;
};

/** A request waiting for approval, as shown where the person answers it. */
export function describePending(p: PendingConsent, detail: Detail = 'plain'): string {
  const lines: string[] = [];
  const kind = p.kind === 'pack' ? 'pack' : 'agent';
  lines.push(`${p.code}  ${p.name} (${kind}) wants to run on this machine.`);
  const asks: string[] = [`it uses ${p.asks.backend}`];
  if (p.asks.mcpServers.length) asks.push(`connects to ${list(p.asks.mcpServers, '')}`);
  if (p.asks.secrets.length)
    asks.push(
      `asks for ${p.asks.secrets.length === 1 ? 'a secret' : `${p.asks.secrets.length} secrets`}`,
    );
  const files = p.asks.files ?? [];
  // By where it is as well: a script that is run with `python run.py` need not be marked as one.
  const isScript = (f: (typeof files)[number]) => f.executable || /\/scripts\//.test(f.path);
  const scripts = files.filter(isScript).length;
  if (files.length)
    asks.push(
      `brings ${files.length === 1 ? 'a file' : `${files.length} files`} with its instructions and skills${
        scripts ? `, ${scripts === 1 ? 'one of them a script' : `${scripts} of them scripts`}` : ''
      }`,
    );
  lines.push(`  What it asks for: ${asks.join('; ')}.`);
  if (p.nameApprovedAt)
    lines.push(
      `  You approved an agent called ${p.name} on ${p.nameApprovedAt.slice(0, 10)}. This one is different: changed since, or another agent of the same name.`,
    );
  if (p.unattended) lines.push('  Nobody started this run here; it would run unattended.');
  if (detail === 'plain') {
    lines.push(`  To allow it: krama runner approve ${p.code}`);
    lines.push(`  To refuse it: krama runner deny ${p.code}`);
    return lines.join('\n');
  }
  lines.push(`  Digest:   ${p.digest}`);
  lines.push(`  Source:   ${sourceText(p.source) ?? 'not stated (the server said nothing)'}`);
  lines.push(`  Backend:  ${p.asks.backend}${p.asks.model ? ` (model ${p.asks.model})` : ''}`);
  lines.push(`  MCP:      ${list(p.asks.mcpServers, 'none')}`);
  lines.push(`  Tools:    ${list(p.asks.tools, 'not restricted by the agent')}`);
  lines.push(`  Secrets:  ${list(p.asks.secrets, 'none')} (names only)`);
  lines.push(
    `  Files:    ${list(
      files.map((f) => (isScript(f) ? `${f.path} (script)` : f.path)),
      'none',
    )}`,
  );
  lines.push(`  Asked at: ${p.at}`);
  lines.push(`  Source and names come from the server and are not checked; the digest is.`);
  return lines.join('\n');
}

export function describeApproved(a: ApprovedBundle, detail: Detail = 'plain'): string {
  if (detail === 'plain') return `${a.name}  approved by ${a.by} on ${a.at.slice(0, 10)}`;
  return [
    `${a.name} (${a.kind})`,
    `  Digest:   ${a.digest}`,
    `  Source:   ${sourceText(a.source) ?? 'not recorded'}`,
    `  Approved: ${a.at} by ${a.by} (${a.via === 'code' ? 'from a request' : 'by digest'})`,
    ...(a.asks ? [`  Asked for: ${a.asks.backend}; MCP ${list(a.asks.mcpServers, 'none')}`] : []),
  ].join('\n');
}

/** The policy in words. `plain`: what the person needs to know; `full`: every setting. */
export function describePolicy(p: PolicyFile, detail: Detail = 'plain'): string {
  const unattended = p.acceptUnattended
    ? 'Scheduled and automatic runs: allowed, but only for agents you approved beforehand.'
    : 'Scheduled and automatic runs: not allowed. Agents run only while you are here.';
  const trusted = p.trustedSources.length
    ? `Trusted sources: ${p.trustedSources.length}.`
    : 'You are asked before each new agent runs.';
  if (detail === 'plain') return [unattended, trusted].join('\n');
  const rule = (r: (typeof p.mcpServers & object)[number]): string =>
    typeof r === 'string' ? r : `${r.name} (${r.command})`;
  return [
    `Backends:           ${p.backends ? list(p.backends, 'none') : 'any the runner knows'}`,
    `Workspace folders:  ${p.workspaceRoots ? list(p.workspaceRoots, 'none') : 'anywhere'}`,
    `MCP servers:        ${p.mcpServers ? list(p.mcpServers.map(rule), 'none') : 'any you approve with an agent'}`,
    `Overlay allow-list: ${p.overlayAllow ? list(p.overlayAllow, 'none') : '* (everything not on the deny-list)'}`,
    `Unattended runs:    ${p.acceptUnattended ? 'accepted (pre-approved digests only)' : 'refused'}`,
    `Trusted sources:    ${
      p.trustedSources.length
        ? p.trustedSources
            .map((t) => {
              const where =
                t.type === 'git' ? `git ${t.url}${t.ref ? `@${t.ref}` : ''}` : `pack ${t.name}`;
              return `${where}${t.digests ? ` (pinned: ${t.digests.length} digest${t.digests.length > 1 ? 's' : ''})` : ''}`;
            })
            .join('; ')
        : 'none'
    }`,
    `Upload limit:       ${p.uploads.maxFileBytes} bytes per file`,
    `Keep awake:         ${p.keepAwake}${p.keepAwake !== 'never' && p.keepAwakeOnlyOnMains ? ' (only on mains power)' : ''}`,
  ].join('\n');
}
