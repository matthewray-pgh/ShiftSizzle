import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { ListRow } from './ListRow';

describe('ListRow', () => {
  it('becomes a link with a chevron when given a route', () => {
    const { container } = render(
      <MemoryRouter>
        <ListRow label="My account" detail="Jen · Owner" to="/account" />
      </MemoryRouter>
    );

    const link = screen.getByRole('link', { name: /My account/ });
    expect(link).toHaveAttribute('href', '/account');
    expect(link).toHaveTextContent('Jen · Owner');
    expect(container.querySelector('.ss-list-row__chevron')).not.toBeNull();
  });

  it('becomes a button when given onClick', () => {
    const onClick = vi.fn();
    render(<ListRow label="Notifications" onClick={onClick} />);

    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('puts a right-hand action beside a plain label, with no chevron', () => {
    const onFind = vi.fn();
    const { container } = render(
      <ListRow label="Tue close" detail="Server" action={<button type="button" onClick={onFind}>Find cover</button>} />
    );

    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Find cover' }));
    expect(onFind).toHaveBeenCalled();
    expect(container.querySelector('.ss-list-row__chevron')).toBeNull();
  });

  it('shows coloured status text on the right', () => {
    render(<ListRow label="Time off" status="Approved" statusTone="success" />);

    expect(screen.getByText('Approved')).toHaveClass('ss-list-row__status', 'is-success');
  });
});
