import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { WeekHeader } from './WeekHeader';

describe('WeekHeader', () => {
  it('shows the week and its status, and moves back and forward', () => {
    const onPrevious = vi.fn();
    const onNext = vi.fn();
    render(<WeekHeader label="Dec 21–27" status="Draft · only managers see it" onPrevious={onPrevious} onNext={onNext} />);

    expect(screen.getByText('Dec 21–27')).toBeInTheDocument();
    expect(screen.getByText('Draft · only managers see it')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Previous week' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next week' }));
    expect(onPrevious).toHaveBeenCalledTimes(1);
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it('disables an arrow that has nowhere to go', () => {
    render(<WeekHeader label="Dec 21–27" onPrevious={vi.fn()} onNext={vi.fn()} nextDisabled />);

    expect(screen.getByRole('button', { name: 'Next week' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Previous week' })).toBeEnabled();
  });
});
