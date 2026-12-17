import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { BottomSheet } from './BottomSheet';

const Harness = ({ onClose = () => {} }) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Open panel</button>
      <BottomSheet
        open={open}
        onClose={() => { setOpen(false); onClose(); }}
        title="Fill a spot"
        subtitle="Tue · Closing · Server"
        footer={<button type="button">Ask Sam</button>}
      >
        <button type="button">Sam Rivera</button>
      </BottomSheet>
    </>
  );
};

const openSheet = () => {
  const trigger = screen.getByRole('button', { name: 'Open panel' });
  trigger.focus();
  fireEvent.click(trigger);
  return trigger;
};

describe('BottomSheet', () => {
  it('renders nothing while closed', () => {
    render(<Harness />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('opens as a labelled modal dialog and moves focus inside', () => {
    render(<Harness />);
    openSheet();

    const dialog = screen.getByRole('dialog', { name: 'Fill a spot' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleDescription('Tue · Closing · Server');
    expect(dialog).toContainElement(document.activeElement);
  });

  it('closes on the close button and gives focus back', () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    const trigger = openSheet();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('closes on Escape', () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    openSheet();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('closes on a tap outside the panel, but not on a tap inside it', () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    openSheet();

    fireEvent.mouseDown(screen.getByRole('button', { name: 'Sam Rivera' }));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.mouseDown(screen.getByTestId('bottom-sheet-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps Tab inside the panel', () => {
    render(<Harness />);
    openSheet();

    const close = screen.getByRole('button', { name: 'Close' });
    const last = screen.getByRole('button', { name: 'Ask Sam' });

    last.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(close).toHaveFocus();

    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
  });
});
