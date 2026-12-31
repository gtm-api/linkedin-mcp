import { afterEach, expect, it, vi } from 'vitest';
import { mountToolNames } from './e2e/registry';
import { linkedinPackages } from '@gtm/mcp-linkedin';
import { dispatch, type DispatchContext } from '@gtm/mcp-runtime';

// delete_linkedin_account: gtm.service.linkedin's DELETE /api/linkedin-accounts/{sid}
// (2026-12-10), the delete of an account whose antidetect browser is already gone. It
// is the account half of delete_antidetect_browser, under that delete's permission, so
// it rides on that tool's mount and is protected the same way (preview then confirm).
// The answers below are the backend's own, as its delete returns them.

const tools = linkedinPackages.flatMap((pkg) => pkg.tools);
const tool = tools.find((t) => t.name === 'delete_linkedin_account')!;
const browserDelete = tools.find((t) => t.name === 'delete_antidetect_browser')!;
const sid = 'ln_ac_aaaaaaaaaaaa';

const ctx: DispatchContext = {
  tool,
  args: { sid },
  scope: { token: 'test', teamSid: null, actor: { type: 'user', sid: null }, permissions: [], traceId: 'test', mountPath: '/mcp/linkedin/browsers' },
  deps: {
    logger: { info: vi.fn(), error: vi.fn() },
    config: {
      envName: 'test', version: 'test', backendTimeoutMs: 1000, responseCharBudget: 48000, maxBatchSize: 1,
      baseUrls: { linkedin: 'https://backend.invalid', id: '', email: '', calendars: '', support: '', orchestration: '' },
      previewGate: { enabled: false, secret: null, ttlSeconds: 1 },
      rateLimit: { enabled: false, windowSeconds: 60, callsPerWindow: 0, writesPerWindow: 0 },
    },
  },
};

// The envelope's meta as McpResponds::mcpMeta() writes it.
const meta = { trace_id: 'test', span_id: '0123456789abcdef', timestamp: '2026-12-10T03:00:00Z', duration_ms: 12, team_sid: 'ts_tm_aaaaaaaaaaaa', actor_type: 'user' };
const deleted = {
  success: true,
  operation: 'delete',
  item: { sid, deleted_at: '2026-12-10T03:00:00+00:00' },
  already_deleted: false,
  soft_deleted: true,
  cascade: {
    summary: 'Deleted 2 related records across 1 tables',
    details: [{ entity: 'linkedin-account-activity-logs', deleted: 2, action: 'failed_pending' }],
    recovery_available_until: null,
  },
  meta,
};
const replay = { ...deleted, already_deleted: true, cascade: null };
const hasBrowser = {
  success: false,
  error: {
    code: 'conflict',
    message: 'This LinkedIn account still has its browser, so it is deleted with that browser: delete the browser (antidetect_browser_sid in the context), which stops the session and takes the account with it.',
    recoverable: false,
    context: { reason: 'account_has_browser', sid, antidetect_browser_sid: 'ab_br_bbbbbbbbbbbb' },
  },
  meta,
};

afterEach(() => vi.unstubAllGlobals());

it('is served on the browsers mount beside the browser delete, and not on the accounts mount at its cap', () => {
  expect(mountToolNames('/mcp/linkedin/browsers')).toContain('delete_linkedin_account');
  expect(mountToolNames('/mcp/linkedin/browsers')).toContain('delete_antidetect_browser');
  expect(mountToolNames('/mcp/linkedin/accounts')).not.toContain('delete_linkedin_account');
  expect(tool.mount).toBe(browserDelete.mount);
});

it('is the protected cascade delete of DELETE /api/linkedin-accounts/{sid}, shaped like the browser delete', () => {
  expect(tool.route).toEqual({ service: 'linkedin', method: 'DELETE', pathTemplate: '/api/linkedin-accounts/{sid}', sidParam: 'sid' });
  expect([tool.operation, tool.envelope, tool.dangerous]).toEqual(['delete', 'delete_cascade', true]);
  expect([browserDelete.operation, browserDelete.envelope, browserDelete.dangerous]).toEqual(['delete', 'delete_cascade', true]);
  expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
});

it('takes the sid of an account and no other sid', () => {
  expect(tool.inputSchema.safeParse({ sid }).success).toBe(true);
  for (const wrong of [{}, { sid: 'ab_br_aaaaaaaaaaaa' }, { sid: 'ln_ac_short' }, { sid: null }]) {
    expect(tool.inputSchema.safeParse(wrong).success, JSON.stringify(wrong)).toBe(false);
  }
});

it('reads the answer of a delete and of its replay', () => {
  expect(tool.outputSchema.safeParse(deleted).success).toBe(true);
  expect(tool.outputSchema.safeParse(replay).success).toBe(true);
});

it('sends one DELETE with no body and hands back the answer, a replay included', async () => {
  for (const body of [deleted, replay]) {
    const fetch = vi.fn().mockResolvedValue(Response.json(body));
    vi.stubGlobal('fetch', fetch);
    const result = await dispatch(ctx);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(body);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toBe(`https://backend.invalid/api/linkedin-accounts/${sid}`);
    expect(init.method).toBe('DELETE');
    expect(init.body).toBeUndefined();
  }
});

it('says that an account with a live browser goes with the browser delete', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json(hasBrowser, { status: 409 }));
  vi.stubGlobal('fetch', fetch);
  const result = await dispatch(ctx);
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('account_has_browser');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(tool.description).toContain('account_has_browser');
  expect(tool.description).toContain('delete_antidetect_browser');
});
