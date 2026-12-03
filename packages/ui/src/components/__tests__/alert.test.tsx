import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Alert, AlertDescription, AlertTitle } from '../alert';

function renderAlert(
  props: { variant?: 'default' | 'destructive' | 'success' | 'warning'; role?: string } = {},
): string {
  return renderToStaticMarkup(
    createElement(
      Alert,
      props,
      createElement(AlertTitle, null, 'Title'),
      createElement(AlertDescription, null, 'Body'),
    ),
  );
}

describe('Alert', () => {
  it('defaults to role="status" for the default variant', () => {
    const html = renderAlert();
    expect(html).toContain('role="status"');
    expect(html).not.toContain('role="alert"');
    expect(html).toContain('Title');
  });

  it('defaults to role="status" for the success variant', () => {
    const html = renderAlert({ variant: 'success' });
    expect(html).toContain('role="status"');
    expect(html).not.toContain('role="alert"');
  });

  it('defaults to role="alert" for the warning variant', () => {
    const html = renderAlert({ variant: 'warning' });
    expect(html).toContain('role="alert"');
    expect(html).not.toContain('role="status"');
  });

  it('defaults to role="alert" for the destructive variant', () => {
    const html = renderAlert({ variant: 'destructive' });
    expect(html).toContain('role="alert"');
    expect(html).not.toContain('role="status"');
  });

  it('lets an explicit role="alert" override the default variant', () => {
    const html = renderAlert({ role: 'alert' });
    expect(html).toContain('role="alert"');
    expect(html).not.toContain('role="status"');
  });

  it('lets an explicit role="status" override the warning variant', () => {
    const html = renderAlert({ variant: 'warning', role: 'status' });
    expect(html).toContain('role="status"');
    expect(html).not.toContain('role="alert"');
  });
});
