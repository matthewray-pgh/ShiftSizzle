import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ToggleChip } from './ToggleChip';

describe('ToggleChip', () => {
  it('shows a tick and aria-pressed when on', () => {
    render(<ToggleChip pressed onChange={vi.fn()}>Opening</ToggleChip>);

    const chip = screen.getByRole('button', { name: /Opening/ });
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(chip).toHaveClass('is-on');
    expect(chip).toHaveTextContent('✓');
  });

  it('has no tick when off, and asks to turn on when tapped', () => {
    const onChange = vi.fn();
    render(<ToggleChip pressed={false} onChange={onChange}>Midday</ToggleChip>);

    const chip = screen.getByRole('button', { name: 'Midday' });
    expect(chip).toHaveAttribute('aria-pressed', 'false');
    expect(chip).not.toHaveTextContent('✓');

    fireEvent.click(chip);
    expect(onChange).toHaveBeenCalledWith(true);
  });
});
