/** Short forms a person writes in capitals. Only ones that are never an ordinary word in the name of a role. */
const CAPITALS = new Set('ai api aws ci cd cto dba gcp ml pm pr qa sdk sre sql ui ux'.split(' '));

/**
 * The name a person reads for an agent. An id is put into words ("security-architect" is "Security architect", "qa" is
 * "QA"); a role somebody wrote ("DevSecOps") is left as it is written.
 */
export function agentName(role: string): string {
  const text = role.trim();
  if (/[A-Z]/.test(text)) return text;
  const words = text.split(/[-_\s]+/).filter(Boolean);
  if (words.length === 0) return text;
  return words
    .map((w, i) =>
      CAPITALS.has(w) ? w.toUpperCase() : i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w,
    )
    .join(' ');
}

/** "Writer" is "W", "Security architect" is "SA", "Pipeline and Deploy" is "PD", "QA" is "QA". */
export function agentInitials(role: string): string {
  const words = agentName(role)
    .split(/[\s/]+/)
    .filter((w) => w && !/^(and|of|the|for)$/i.test(w));
  if (words.length === 1 && /^[A-Z]{2}$/.test(words[0]!)) return words[0]!;
  return (
    words
      .slice(0, 2)
      .map((w) => w.charAt(0).toUpperCase())
      .join('') || '?'
  );
}
