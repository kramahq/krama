import type { ToolKeyAs } from '@kramahq/contract';
import { useId } from 'react';
import { Input } from '@/components/ui/base/input';
import { Field } from '@/components/ui/primitives';
import { Select } from '@/components/ui/select';

const HEADER = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;
const PARAMETER = /^[A-Za-z0-9_.~-]{1,100}$/;

/** What is wrong with how a key is sent, by field; empty when nothing is. */
export const keyAsProblem = (as: ToolKeyAs): string | undefined =>
  as.in === 'header' && !HEADER.test(as.name)
    ? 'Give the name of the header, like X-API-Key'
    : as.in === 'query' && !PARAMETER.test(as.name)
      ? 'Give the name used in the address, like apiKey'
      : undefined;

const nothing = { autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false } as const;

/**
 * How a tool at an address takes its key: a bearer token, a header of its own, or a part of the address. The line under it
 * shows what is sent, with the key's name in place of the key.
 */
export function KeyAsFields({
  variable,
  value,
  onChange,
  tried,
}: {
  /** The name of the key, for the example. */
  variable: string;
  value: ToolKeyAs;
  onChange: (as: ToolKeyAs) => void;
  /** The form was sent once: say what is missing. */
  tried?: boolean;
}) {
  const id = useId();
  const problem = tried ? keyAsProblem(value) : undefined;
  const key = variable || 'YOUR_KEY';
  const example =
    value.in === 'bearer'
      ? `Authorization: Bearer ${key}`
      : value.in === 'header'
        ? `${value.name || 'X-API-Key'}: ${value.prefix ?? ''}${key}`
        : `?${value.name || 'apiKey'}=${key}`;
  return (
    <>
      <Field label="How the key is sent" htmlFor={`${id}-in`}>
        <Select
          id={`${id}-in`}
          value={value.in}
          onChange={(e) => {
            const to = e.target.value;
            onChange(
              to === 'header'
                ? { in: 'header', name: '' }
                : to === 'query'
                  ? { in: 'query', name: '' }
                  : { in: 'bearer' },
            );
          }}
          className="w-full"
        >
          <option value="bearer">Bearer token</option>
          <option value="header">Another header</option>
          <option value="query">In the address</option>
        </Select>
      </Field>
      {value.in === 'header' && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Header" htmlFor={`${id}-name`} error={problem}>
            <Input
              id={`${id}-name`}
              value={value.name}
              placeholder="X-API-Key"
              {...nothing}
              onChange={(e) => onChange({ ...value, name: e.target.value.trim() })}
              aria-invalid={!!problem}
              className="measured w-full"
            />
          </Field>
          <Field label="Before the key" htmlFor={`${id}-prefix`} optional>
            <Input
              id={`${id}-prefix`}
              value={value.prefix ?? ''}
              placeholder="Token "
              {...nothing}
              onChange={(e) => onChange({ ...value, prefix: e.target.value })}
              className="measured w-full"
            />
          </Field>
        </div>
      )}
      {value.in === 'query' && (
        <Field label="Name in the address" htmlFor={`${id}-param`} error={problem}>
          <Input
            id={`${id}-param`}
            value={value.name}
            placeholder="apiKey"
            {...nothing}
            onChange={(e) => onChange({ ...value, name: e.target.value.trim() })}
            aria-invalid={!!problem}
            className="measured w-full"
          />
        </Field>
      )}
      <p className="m-0 text-[13px] text-ink3">
        Sends <code className="measured break-all whitespace-pre-wrap">{example}</code>
      </p>
    </>
  );
}
