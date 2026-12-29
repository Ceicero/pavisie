import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { queryKeys, useRequestDataDelete, useRequestDataExport } from '../src/lib/dashboard/queries';

const G1 = queryKeys.dataRequests('g1');
const G2 = queryKeys.dataRequests('g2');

type ExportMutation = ReturnType<typeof useRequestDataExport>;
type DeleteMutation = ReturnType<typeof useRequestDataDelete>;

let client: QueryClient | undefined;

afterEach(() => {
  vi.unstubAllGlobals();
  client?.clear();
  client = undefined;
});

function setup(outcome: 'success' | 'error500' | 'network') {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  client = queryClient;
  queryClient.setQueryData(G1, { items: [] });
  queryClient.setQueryData(G2, { items: [] });
  expect(queryClient.getQueryState(G1)?.isInvalidated).toBe(false);
  expect(queryClient.getQueryState(G2)?.isInvalidated).toBe(false);

  const fetchMock = vi.fn(async () => {
    if (outcome === 'network') throw new TypeError('Failed to fetch');
    if (outcome === 'error500') {
      return new Response(JSON.stringify({ error: { code: 'internal_error', message: 'Queue failed' } }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ id: 'req-1', status: 'pending' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);

  const captured: { requestExport?: ExportMutation; requestDelete?: DeleteMutation } = {};
  function Probe() {
    captured.requestExport = useRequestDataExport('g1');
    captured.requestDelete = useRequestDataDelete('g1');
    return null;
  }
  renderToStaticMarkup(createElement(QueryClientProvider, { client: queryClient }, createElement(Probe)));
  if (!captured.requestExport || !captured.requestDelete) throw new Error('Hooks were not captured');

  function expectOnlyG1Invalidated() {
    expect(queryClient.getQueryState(G1)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(G2)?.isInvalidated).toBe(false);
  }

  return {
    fetchMock,
    requestExport: captured.requestExport,
    requestDelete: captured.requestDelete,
    expectOnlyG1Invalidated,
  };
}

describe('data request mutations', () => {
  it('invalidates the data requests list when an export request succeeds', async () => {
    const { fetchMock, requestExport, expectOnlyG1Invalidated } = setup('success');
    await expect(requestExport.mutateAsync()).resolves.toMatchObject({ id: 'req-1' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain('/guilds/g1/data/export');
    expectOnlyG1Invalidated();
  });

  it('invalidates the data requests list when an export request fails', async () => {
    const { requestExport, expectOnlyG1Invalidated } = setup('error500');
    await expect(requestExport.mutateAsync()).rejects.toThrow();
    expectOnlyG1Invalidated();
  });

  it('invalidates the data requests list when a delete request succeeds', async () => {
    const { fetchMock, requestDelete, expectOnlyG1Invalidated } = setup('success');
    await expect(requestDelete.mutateAsync('g1')).resolves.toMatchObject({ id: 'req-1' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain('/guilds/g1/data/delete');
    expectOnlyG1Invalidated();
  });

  it('invalidates the data requests list when a delete request fails', async () => {
    const { requestDelete, expectOnlyG1Invalidated } = setup('network');
    await expect(requestDelete.mutateAsync('g1')).rejects.toThrow();
    expectOnlyG1Invalidated();
  });
});
