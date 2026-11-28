import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { EmptyState } from '../empty-state';

afterEach(cleanup);

describe('EmptyState', () => {
  it('defaults to role="status"', () => {
    render(<EmptyState title="No items yet" />);
    expect(screen.getByRole('status').textContent).toContain('No items yet');
  });

  it('lets role="alert" override the default and is not a status', () => {
    render(<EmptyState title="Something went wrong" role="alert" />);
    expect(screen.getByRole('alert').textContent).toContain('Something went wrong');
    expect(screen.queryByRole('status')).toBeNull();
  });
});
