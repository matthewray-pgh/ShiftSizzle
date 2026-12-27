import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Card } from './Card';

describe('Card', () => {
  it('names the card region by its heading band', () => {
    render(<Card title="Needs you now"><p>Body</p></Card>);

    const region = screen.getByRole('region', { name: 'Needs you now' });
    expect(region).toHaveTextContent('Body');
    expect(screen.getByRole('heading', { level: 2, name: 'Needs you now' })).toBeInTheDocument();
  });

  it('renders without a heading band', () => {
    const { container } = render(<Card><p>Just content</p></Card>);

    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(container.querySelector('.ss-card__band')).toBeNull();
    expect(screen.getByText('Just content')).toBeInTheDocument();
  });
});
