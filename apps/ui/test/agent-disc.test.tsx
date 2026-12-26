import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DiscStack } from '@/components/agent-disc';
import { agentInitials, agentName } from '@/lib/agent-name';

describe('the name of an agent', () => {
  it('puts an id into words and leaves a written role alone', () => {
    expect(agentName('security-architect')).toBe('Security architect');
    expect(agentName('qa')).toBe('QA');
    expect(agentName('aws_platform-agent')).toBe('AWS platform agent');
    expect(agentName('DevSecOps')).toBe('DevSecOps');
    expect(agentName('Fact checker')).toBe('Fact checker');
  });

  it('takes initials from the words', () => {
    expect(agentInitials('security-architect')).toBe('SA');
    expect(agentInitials('qa')).toBe('QA');
    expect(agentInitials('writer')).toBe('W');
    expect(agentInitials('Pipeline and Deploy')).toBe('PD');
    expect(agentInitials('')).toBe('?');
  });
});

describe('DiscStack', () => {
  it('shows four discs and counts the rest, and reads out every name', () => {
    render(<DiscStack names={['lead', 'writer', 'qa', 'editor', 'designer', 'tester']} />);
    const stack = screen.getByRole('img', { name: 'Lead, Writer, QA, Editor, Designer, Tester' });
    expect(stack.textContent).toBe('LWQAE+2');
  });

  it('shows a fifth disc instead of "+1"', () => {
    render(<DiscStack names={['a', 'b', 'c', 'd', 'e']} />);
    expect(screen.getByRole('img').textContent).toBe('ABCDE');
  });
});
