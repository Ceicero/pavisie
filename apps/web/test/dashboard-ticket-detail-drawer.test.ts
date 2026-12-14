import { describe, expect, it } from 'vitest';
import { ticketDrawerState } from '../src/components/dashboard/tickets/ticket-detail-drawer';

// The drawer body renders inside a Radix Sheet portal, which comes out empty under renderToStaticMarkup, so the
// view choice is tested through the exported helper. The portal rendering itself is checked by inspection.

const ticket = { id: 't1', number: 1 };
const failure = new Error('ticket failed');

describe('ticketDrawerState', () => {
  it("returns 'error' when there is no ticket and the load failed", () => {
    expect(ticketDrawerState({ ticket: undefined, isLoading: false, error: failure })).toBe('error');
  });

  it("returns 'loading' when there is no ticket and it is still loading", () => {
    expect(ticketDrawerState({ ticket: undefined, isLoading: true, error: null })).toBe('loading');
  });

  it("returns 'loading' when there is no ticket and nothing has errored yet", () => {
    expect(ticketDrawerState({ ticket: undefined, isLoading: false, error: null })).toBe('loading');
  });

  it("returns 'content' when the ticket is loaded and there is no error", () => {
    expect(ticketDrawerState({ ticket, isLoading: false, error: null })).toBe('content');
  });

  it("returns 'content' when the ticket is loaded but a background refetch failed", () => {
    expect(ticketDrawerState({ ticket, isLoading: false, error: failure })).toBe('content');
  });
});
