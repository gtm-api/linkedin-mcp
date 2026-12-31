import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { dispatch } from './dispatcher';
import { backendFetch } from './backend-client';
import { type FailureNote, withFailureNote } from './failure-note';
import type { DispatchContext, RuntimeDeps, ToolDefinition } from './types';

// The status-vs-envelope decision table. Everything else in dispatch() is a
// pass-through to functions with their own suites (error-map, envelope); what
// belongs HERE is which renderer a given backend answer reaches. The one that
// was missing, and that this file exists to pin: an HTTP error whose body is
// NOT the platform envelope must never render as success (2026-08-21, the
// trace-id 422 that reached callers as a success-shaped result and logged
// ok:true).
vi.mock('./backend-client', () => ({ backendFetch: vi.fn() }));
const fetchMock = vi.mocked(backendFetch);

const deps = {
  config: { envName: 'test', version: '0', baseUrls: { linkedin: '', id: '', orchestration: '', email: '', calendars: '', support: '' }, backendTimeoutMs: 1, responseCharBudget: 1, maxBatchSize: 16, rateLimit: { enabled: false, windowSeconds: 60, callsPerWindow: 0, writesPerWindow: 0 }, previewGate: { enabled: false, secret: null, ttlSeconds: 1 } },
  logger: { info() {}, error() {} },
} as RuntimeDeps;

const tool: ToolDefinition = {
  name: 'search_linkedin_accounts', description: 'd', service: 'linkedin', entity: 'e', mount: 'm',
  route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/search' },
  operation: 'search', envelope: 'search', availability: 'ga', dangerous: false, inputSchema: z.object({ _meta: z.any().optional() }), outputSchema: z.any(),
  annotations: { title: 't', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};
const ctx = { tool, args: {}, deps } as unknown as DispatchContext;

describe('dispatch status/envelope routing', () => {
  it('renders a 2xx platform envelope as success', async () => {
    fetchMock.mockResolvedValueOnce({ kind: 'ok', status: 200, envelope: { success: true, data: [] } });
    const r = await dispatch(ctx);
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent).toMatchObject({ success: true });
  });

  it('routes a platform error envelope to the code-specific mapper', async () => {
    fetchMock.mockResolvedValueOnce({
      kind: 'ok', status: 404,
      envelope: { success: false, error: { code: 'not_found', message: 'no such sid' } },
    });
    const r = await dispatch(ctx);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/no such sid/);
  });

  it('never renders an HTTP error without the platform envelope as success', async () => {
    // The 2026-08-21 live body: Laravel's own validation rendering, no
    // `success` field at all, minted by an auth-layer throw.
    fetchMock.mockResolvedValueOnce({
      kind: 'ok', status: 422,
      envelope: { message: 'The trace id field must be a valid UUID.', errors: { trace_id: ['The trace id field must be a valid UUID.'] } },
    });
    const r = await dispatch(ctx);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/HTTP 422/);
    expect(r.content[0].text).toMatch(/not from the tool arguments/i);
  });

  it('treats an empty-body 5xx the same way', async () => {
    fetchMock.mockResolvedValueOnce({ kind: 'ok', status: 502, envelope: {} });
    const r = await dispatch(ctx);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/HTTP 502/);
  });

  it('still renders transport failures via the transport path', async () => {
    fetchMock.mockResolvedValueOnce({ kind: 'transport_error', reason: 'timeout', detail: 'abort' });
    const r = await dispatch(ctx);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/timeout/i);
  });
});

// The renderers above word the refusal for the caller; what the log says of it is
// noted here, where it is known which of them the answer went to.
describe('dispatch notes why a call was not answered', () => {
  const receipt: ToolDefinition = { ...tool, writeReceipt: { matches: () => false, advice: 'Look first.' } };
  const local: ToolDefinition = {
    ...tool,
    localHandler: async () => {
      throw new Error('index down');
    },
  };

  it.each<[string, ToolDefinition, Awaited<ReturnType<typeof backendFetch>>, FailureNote | null]>([
    ['nothing on success', tool, { kind: 'ok', status: 200, envelope: { success: true } }, null],
    ['the service\'s code', tool, { kind: 'ok', status: 404, envelope: { success: false, error: { code: 'not_found' } } }, { reason: 'backend_4xx', code: 'not_found', fields: [] }],
    ['the status without an envelope', tool, { kind: 'ok', status: 502, envelope: {} }, { reason: 'backend_5xx', code: 'http_502', fields: [] }],
    ['the fuse', tool, { kind: 'transport_error', reason: 'timeout', detail: 'abort' }, { reason: 'backend_timeout' }],
    ['a dead connection', tool, { kind: 'transport_error', reason: 'network', detail: 'x' }, { reason: 'backend_unreachable' }],
    ['a body that is not JSON', tool, { kind: 'transport_error', reason: 'non_json', status: 520, detail: 'x' }, { reason: 'backend_unreadable', code: 'http_520' }],
    ['a write nothing proves', receipt, { kind: 'ok', status: 200, envelope: { success: true } }, { reason: 'write_not_confirmed' }],
    ['a tool of this worker', local, { kind: 'ok', status: 200, envelope: {} }, { reason: 'tool_failed' }],
  ])('%s', async (_what, definition, answer, expected) => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(answer);

    const { result, note } = await withFailureNote(() => dispatch({ ...ctx, tool: definition, scope: { traceId: 't' } as DispatchContext['scope'] }));

    expect(note).toEqual(expected);
    expect(result.isError ?? false).toBe(expected !== null);
  });
});
