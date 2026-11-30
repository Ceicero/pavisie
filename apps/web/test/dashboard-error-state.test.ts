import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ErrorState } from '../src/components/dashboard/error-state';

describe('ErrorState', () => {
  it('renders with role="alert" instead of EmptyState\'s default role="status"', () => {
    const html = renderToStaticMarkup(createElement(ErrorState, { error: new Error('network down') }));
    expect(html).toContain('role="alert"');
    expect(html).not.toContain('role="status"');
    expect(html).toContain('Something went wrong');
    expect(html).toContain('network down');
  });
});
