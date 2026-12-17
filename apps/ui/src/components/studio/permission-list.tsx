import type { PermissionRequest } from '@kramahq/contract';
import { Permissions } from '@/components/catalog/permissions';

/**
 * What a version asks to be allowed, in the words of the install review. Read-only, or, given `value` and `onChange`,
 * a checkbox per permission that a person ticks (never ticked for them).
 */
export function PermissionList({
  permissions,
  value,
  onChange,
  inset,
}: {
  permissions: PermissionRequest[];
  /** The ids ticked so far. */
  value?: string[];
  onChange?: (ids: string[]) => void;
  /** Inside a card or a notice: a bordered list instead of cards. */
  inset?: boolean;
}) {
  return (
    <Permissions
      permissions={permissions}
      {...(onChange ? { granted: value ?? [], onChange } : {})}
      {...(inset ? { inset } : {})}
    />
  );
}
