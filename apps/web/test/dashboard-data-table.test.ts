import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DataTable, type DataTableColumn } from '../src/components/dashboard/data-table';

interface Row {
  id: string;
  name: string;
}

const columns: DataTableColumn<Row>[] = [{ key: 'name', header: 'Name', render: (row) => row.name }];
const cachedRows: Row[] = [{ id: '1', name: 'cached-row-one' }];

function render(props: { rows: Row[] | undefined; error?: unknown }): string {
  return renderToStaticMarkup(
    createElement(DataTable<Row>, {
      columns,
      rows: props.rows,
      rowKey: (row) => row.id,
      error: props.error,
      onRetry: () => undefined,
      emptyTitle: 'Nothing here yet',
    }),
  );
}

describe('DataTable error handling', () => {
  it('keeps cached rows and shows no error when a refetch fails', () => {
    const html = render({ rows: cachedRows, error: new Error('refetch failed') });
    expect(html).toContain('cached-row-one');
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('Try again');
  });

  it('shows ErrorState with Try again when rows are undefined and the query failed', () => {
    const html = render({ rows: undefined, error: new Error('load failed') });
    expect(html).toContain('role="alert"');
    expect(html).toContain('load failed');
    expect(html).toContain('Try again');
  });

  it('shows ErrorState with Try again when rows are empty and the query failed', () => {
    const html = render({ rows: [], error: new Error('load failed') });
    expect(html).toContain('role="alert"');
    expect(html).toContain('load failed');
    expect(html).toContain('Try again');
    expect(html).not.toContain('Nothing here yet');
  });

  it('shows the empty state title when rows are empty and there is no error', () => {
    const html = render({ rows: [] });
    expect(html).toContain('Nothing here yet');
    expect(html).not.toContain('role="alert"');
  });
});
