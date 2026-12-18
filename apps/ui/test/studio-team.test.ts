import type { StudioOutline, StudioOutlineAgent } from '@kramahq/contract';
import { ApiError } from '@kramahq/sdk';
import { describe, expect, it } from 'vitest';
import {
  possibleCallees,
  possibleCallers,
  reachableFrom,
  studioFieldErrors,
  variableFrom,
} from '@/lib/studio';

const agent = (
  id: string,
  calls: string[] = [],
  extra: Partial<StudioOutlineAgent> = {},
): StudioOutlineAgent => ({
  id,
  role: id,
  description: '',
  kind: 'own',
  lead: false,
  tools: [],
  skills: [],
  secrets: [],
  calls: calls.map((a) => ({ agent: a })),
  calledBy: [],
  depth: 0,
  ...extra,
});

/** lead calls writer and researcher; writer calls checker; designer is called by nobody. */
const outline: StudioOutline = {
  lead: 'lead',
  agents: [
    agent('lead', ['writer', 'researcher'], { lead: true }),
    agent('writer', ['checker']),
    agent('researcher'),
    agent('checker'),
    agent('designer'),
    agent('remote', [], { kind: 'external' }),
  ],
  levels: [],
  steps: [],
  stops: [],
  inputs: [],
};

const ids = (list: { id: string }[]) => list.map((a) => a.id).sort();

describe('who can call whom in a team', () => {
  it('finds every agent an agent reaches, through others too', () => {
    expect([...reachableFrom(outline, 'lead')].sort()).toEqual(['checker', 'researcher', 'writer']);
    expect([...reachableFrom(outline, 'checker')]).toEqual([]);
  });

  it('offers as callees only agents that are not called yet and make no loop', () => {
    // The lead already calls writer and researcher; checker is reached through writer but not called directly.
    expect(ids(possibleCallees(outline, 'lead'))).toEqual(['checker', 'designer', 'remote']);
    // checker cannot call writer or lead: they reach checker, so it would be a loop.
    expect(ids(possibleCallees(outline, 'checker'))).toEqual(['designer', 'remote', 'researcher']);
  });

  it('offers as callers only agents that would not end up calling themselves, and never an external one', () => {
    expect(ids(possibleCallers(outline, 'designer'))).toEqual([
      'checker',
      'lead',
      'researcher',
      'writer',
    ]);
    // writer reaches checker, so checker cannot call writer; lead calls it already.
    expect(ids(possibleCallers(outline, 'writer'))).toEqual(['designer', 'researcher']);
  });
});

describe('a refused change, field by field', () => {
  it('puts each error under the last name of its field', () => {
    const e = new ApiError('Validation failed', 422, {
      type: 'x',
      title: 'Validation failed',
      status: 422,
      code: 'validation_failed',
      errors: [
        { field: 'changes.0.id', message: 'Start with a letter' },
        { field: 'hint', message: 'Too long' },
      ],
    } as never);
    expect(studioFieldErrors(e)).toEqual({
      fields: { id: 'Start with a letter', hint: 'Too long' },
      other: undefined,
    });
  });

  it('keeps an error without a field, or any other failure, for the top of the dialog', () => {
    expect(studioFieldErrors(new ApiError('Someone else changed it', 409))).toEqual({
      fields: {},
      other: 'Someone else changed it',
    });
    const loose = new ApiError('Bad', 422, {
      errors: [{ field: 'changes.0', message: 'Not a change' }],
    } as never);
    expect(studioFieldErrors(loose)).toEqual({ fields: {}, other: 'Not a change' });
  });
});

describe('the variable suggested for a secret', () => {
  it('is the name in capitals with underscores', () => {
    expect(variableFrom('github-token')).toBe('GITHUB_TOKEN');
    expect(variableFrom('search.api key')).toBe('SEARCH_API_KEY');
    expect(variableFrom('9lives')).toBe('LIVES');
    expect(variableFrom('')).toBe('');
  });
});
