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
    expect(mark!.className).toContain('dark:bg-[#636366]');
    const other = screen.getByRole('tab', { name: 'Overview', selected: false });
    expect(other.querySelector('[data-glass-highlight]')).toBeNull();
  });
});
