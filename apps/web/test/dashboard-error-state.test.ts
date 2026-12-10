import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../src/lib/dashboard/api';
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


const PERMISSION_MESSAGE = 'You do not have permission to manage this server.';
const noop = () => undefined;

describe('ErrorState permission (403) handling', () => {
  it('uses the API permission message as the title and hides Try again for 403 permission_denied', () => {
    const error = new ApiClientError(PERMISSION_MESSAGE, { code: 'permission_denied', status: 403 });
    const html = renderToStaticMarkup(createElement(ErrorState, { error, onRetry: noop }));
    expect(html).toContain(PERMISSION_MESSAGE);
    expect(html.split(PERMISSION_MESSAGE).length - 1).toBe(1);
    expect(html).not.toContain('Something went wrong');
    expect(html).not.toContain('Try again');
    expect(html).toContain('role="alert"');
  });

  it('keeps the generic title and Try again for a 403 data_collection_disabled', () => {
    const error = new ApiClientError('Analytics are unavailable until this server opts into data collection.', {
      code: 'data_collection_disabled',
      status: 403,
    });
    const html = renderToStaticMarkup(createElement(ErrorState, { error, onRetry: noop }));
    expect(html).toContain('Something went wrong');
    expect(html).toContain('Analytics are unavailable until this server opts into data collection.');
    expect(html).toContain('Try again');
  });

  it('keeps the generic title and Try again for a 500', () => {
    const error = new ApiClientError('Internal error', { code: 'internal_error', status: 500 });
    const html = renderToStaticMarkup(createElement(ErrorState, { error, onRetry: noop }));
    expect(html).toContain('Something went wrong');
    expect(html).toContain('Internal error');
    expect(html).toContain('Try again');
  });

  it('is unchanged for a plain Error', () => {
    const html = renderToStaticMarkup(
      createElement(ErrorState, { error: new Error('network down'), onRetry: noop }),
    );
    expect(html).toContain('Something went wrong');
    expect(html).toContain('network down');
    expect(html).toContain('Try again');
  });
});
