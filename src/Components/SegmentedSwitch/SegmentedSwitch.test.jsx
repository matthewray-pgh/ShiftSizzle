import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { SegmentedSwitch } from './SegmentedSwitch';

const OPTIONS = [
  { value: 'mine', label: 'My shifts' },
  { value: 'all', label: 'Everyone' },
];

const Harness = ({ onChange = () => {} }) => {
  const [value, setValue] = useState('mine');
  return (
    <SegmentedSwitch
      label="Whose shifts"
      options={OPTIONS}
      value={value}
      onChange={(next) => { setValue(next); onChange(next); }}
    />
  );
};

describe('SegmentedSwitch', () => {
  it('is a radio group with one choice checked', () => {
    render(<Harness />);

    expect(screen.getByRole('radiogroup', { name: 'Whose shifts' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'My shifts' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: 'Everyone' })).toHaveAttribute('aria-checked', 'false');
  });

  it('changes on tap', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);

    fireEvent.click(screen.getByRole('radio', { name: 'Everyone' }));
    expect(onChange).toHaveBeenCalledWith('all');
    expect(screen.getByRole('radio', { name: 'Everyone' })).toHaveAttribute('aria-checked', 'true');
  });

  it('keeps one tab stop and moves with the arrow keys', () => {
    render(<Harness />);

    expect(screen.getByRole('radio', { name: 'My shifts' })).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('radio', { name: 'Everyone' })).toHaveAttribute('tabindex', '-1');

    fireEvent.keyDown(screen.getByRole('radio', { name: 'My shifts' }), { key: 'ArrowRight' });
    expect(screen.getByRole('radio', { name: 'Everyone' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: 'Everyone' })).toHaveFocus();

    fireEvent.keyDown(screen.getByRole('radio', { name: 'Everyone' }), { key: 'ArrowRight' });
    expect(screen.getByRole('radio', { name: 'My shifts' })).toHaveAttribute('aria-checked', 'true');
  });
});
