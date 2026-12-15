import { afterEach, describe, expect, it, vi } from 'vitest';
import Ajv from 'ajv';
import { inputModel, readInputs } from '../src/lib/pack-inputs';

// The served app's content security policy forbids building code at run time, which is how the validator is made.
describe('pack inputs where the page may not build code', () => {
  afterEach(() => vi.restoreAllMocks());

  const blocked = () =>
    vi.spyOn(Ajv.prototype, 'compile').mockImplementation(() => {
      throw new EvalError('Refused to evaluate a string as JavaScript');
    });

  it('still lets a run start, and still asks for required fields', () => {
    blocked();
    const model = inputModel({
      type: 'object',
      properties: { brand: { type: 'string' } },
      required: ['brand'],
    });
    expect(model.problem).toBeUndefined();
    expect(readInputs(model, {}).errors).toEqual(['Inputs: brand is required']);
    expect(readInputs(model, { fields: { brand: 'Tea House' } })).toEqual({
      params: { brand: 'Tea House' },
      errors: [],
    });
  });

  it('does not build a validator for a pack that declares no inputs', () => {
    const compile = blocked();
    const model = inputModel({});
    expect(compile).not.toHaveBeenCalled();
    expect(readInputs(model, {}).errors).toEqual([]);
  });
});
