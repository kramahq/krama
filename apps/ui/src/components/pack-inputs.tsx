import { Select } from '@/components/ui/select';
import { Input } from '@/components/ui/base/input';
import { Textarea } from '@/components/ui/base/textarea';
import { useId, useState } from 'react';
import type { InputDraft, InputModel } from '@/lib/pack-inputs';
import { Card, Disclosure, Field, Notice } from './ui/primitives';

export function PackInputs({
  model,
  draft,
  onChange,
  errors,
}: {
  model: InputModel;
  draft: InputDraft;
  onChange: (draft: InputDraft) => void;
  errors: string[];
}) {
  const id = useId();
  // The list of what is wrong waits until the person has left a field here once: not while they are still filling in.
  const [touched, setTouched] = useState(false);
  const updateField = (name: string, value: string) =>
    onChange({ ...draft, fields: { ...draft.fields, [name]: value } });
  const jsonTitle = model.wholeJson ? 'Inputs (JSON)' : 'Additional inputs (JSON)';
  return (
    <Card className="flex flex-col gap-4 p-4" onBlur={() => setTouched(true)}>
      <div className="flex flex-col gap-1">
        <h2 className="m-0 text-sm font-medium">Pack inputs</h2>
        <p className="m-0 text-[13px] text-ink2">
          Details this pack needs alongside your request. Required fields are marked.
        </p>
      </div>
      {model.problem && <Notice tone="bad">{model.problem}</Notice>}
      {!model.problem &&
        !model.wholeJson &&
        model.fields.map((field, i) => {
          const fieldId = `${id}-f${i}`;
          const value =
            draft.fields && Object.hasOwn(draft.fields, field.name)
              ? draft.fields[field.name]!
              : field.initial;
          const options = Array.isArray(field.schema.enum) ? field.schema.enum : undefined;
          return (
            <Field
              key={field.name}
              htmlFor={fieldId}
              label={`${field.label}${field.required ? ' (required)' : ''}`}
              hint={field.description}
            >
              {options ? (
                <Select
                  id={fieldId}
                  className="w-full"
                  value={value}
                  onChange={(e) => updateField(field.name, e.target.value)}
                >
                  <option value="">Choose a value</option>
                  {options.map((option, n) => (
                    <option key={n} value={JSON.stringify(option)}>
                      {typeof option === 'string' ? option : JSON.stringify(option)}
                    </option>
                  ))}
                </Select>
              ) : field.schema.type === 'boolean' ? (
                <Select
                  id={fieldId}
                  className="w-full"
                  value={value}
                  onChange={(e) => updateField(field.name, e.target.value)}
                >
                  <option value="">Not set</option>
                  <option value="true">Yes</option>
                  <option value="false">No</option>
                </Select>
              ) : ['string', 'number', 'integer'].includes(String(field.schema.type)) ? (
                <Input
                  id={fieldId}
                  className="w-full"
                  value={value}
                  inputMode={field.schema.type === 'string' ? 'text' : 'decimal'}
                  onChange={(e) => updateField(field.name, e.target.value)}
                />
              ) : (
                <Textarea
                  id={fieldId}
                  className="measured w-full"
                  rows={3}
                  value={value}
                  placeholder="JSON value"
                  onChange={(e) => updateField(field.name, e.target.value)}
                />
              )}
            </Field>
          );
        })}
      {!model.problem && model.extraJson && (
        <Disclosure title={jsonTitle} defaultOpen={model.wholeJson}>
          <label className="flex flex-col gap-1.5">
            <span className="text-[13px] text-ink3">
              Enter a JSON object. Values are checked against this pack’s schema
            </span>
            <Textarea
              aria-label={model.wholeJson ? 'Inputs JSON' : 'Additional inputs JSON'}
              className="measured w-full"
              rows={5}
              value={draft.json ?? model.initialJson}
              onChange={(e) => onChange({ ...draft, json: e.target.value })}
            />
          </label>
        </Disclosure>
      )}
      {!model.problem && touched && errors.length > 0 && (
        <ul
          aria-label="Pack input errors"
          className="m-0 flex list-none flex-col gap-0.5 p-0 text-[13px] text-bad"
        >
          {errors.map((error, i) => (
            <li key={i}>{error}</li>
          ))}
        </ul>
      )}
    </Card>
  );
}
