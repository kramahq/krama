import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Tabs } from '@/components/ui/primitives';

const options = [
  { value: 'overview', label: 'Overview' },
  { value: 'cost', label: 'Cost' },
] as const;

describe('Tabs', () => {
  it('marks only the chosen tab, with a lighter mark in dark than the track it lies on', () => {
    render(<Tabs label="Run" value="cost" onChange={() => {}} options={options} />);
    const cost = screen.getByRole('tab', { name: 'Cost', selected: true });
    const mark = cost.querySelector('[data-glass-highlight]');
    expect(mark).not.toBeNull();
    // The track is a dark grey; anything darker than a middle grey would not be seen on it.
    const dark = /dark:bg-\[#([0-9a-f]{6})\]/.exec(mark!.className)?.[1];
    const parts = dark?.match(/../g)?.map((h) => parseInt(h, 16)) ?? [];
    expect(Math.min(...parts)).toBeGreaterThan(80);
    const other = screen.getByRole('tab', { name: 'Overview', selected: false });
    expect(other.querySelector('[data-glass-highlight]')).toBeNull();
  });
});
