import { afterEach, expect, it, vi } from 'vitest';
import { mountToolNames } from './e2e/registry';
import { linkedinPackages } from '@gtm/mcp-linkedin';
import { dispatch, type DispatchContext } from '@gtm/mcp-runtime';

const tool = linkedinPackages.flatMap(pkg => pkg.tools).find(t => t.name === 'request_join_linkedin_group')!;
const args = { sid: 'ln_ac_aaaaaaaaaaaa', group_ln_id: '9007199254740993123' };
const ctx: DispatchContext = {
  tool, args,
  scope: { token: 'test', teamSid: null, actor: { type: 'user', sid: null }, permissions: [], traceId: 'test', mountPath: '/mcp/linkedin/network' },
  deps: {
    logger: { info: vi.fn(), error: vi.fn() },
    config: {
      envName: 'test', version: 'test', backendTimeoutMs: 1000, responseCharBudget: 48000, maxBatchSize: 1,
      baseUrls: { linkedin: 'https://backend.invalid', id: '', email: '', support: '', orchestration: '' },
      previewGate: { enabled: false, secret: null, ttlSeconds: 1 },
      rateLimit: { enabled: false, windowSeconds: 60, callsPerWindow: 0, writesPerWindow: 0 },
    },
  },
};
const envelope = {
  success: true, operation: 'action', action: 'request-join-group', item: { sid: args.sid },
  result: { status: 'requested', group_ln_id: args.group_ln_id, activity_log: { sid: 'log', status: 'success', action_type: 'request_join_group' } },
};

afterEach(() => vi.unstubAllGlobals());

it.each(['requested', 'joined'])('returns the confirmed group status %s unchanged', async (status) => {
  const receipt = { ...envelope, result: { ...envelope.result, status } };
  const fetch = vi.fn().mockResolvedValue(Response.json(receipt));
  vi.stubGlobal('fetch', fetch);
  const result = await dispatch(ctx);
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toEqual(receipt);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('requires a receipt for the same account and group, including after a gateway or transport failure', async () => {
  const responses = [
    new Response(null, { status: 204 }), new Response(null), new Response(null, { status: 504 }),
    Response.json({}), Response.json({ success: true, result: {} }),
    Response.json({ ...envelope, item: { sid: 'ln_ac_bbbbbbbbbbbb' } }),
    Response.json({ ...envelope, result: { ...envelope.result, group_ln_id: '123' } }),
    Response.json({ ...envelope, result: { ...envelope.result, status: 'rejected' } }),
    new TypeError('Connection closed'), new DOMException('Aborted', 'AbortError'),
  ];
  for (const response of responses) {
    const fetch = vi.fn();
    if (response instanceof Response) fetch.mockResolvedValue(response);
    else fetch.mockRejectedValue(response);
    vi.stubGlobal('fetch', fetch);
    const result = await dispatch(ctx);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Check the group in LinkedIn');
    expect(result.content[0].text).not.toMatch(/retry shortly|a retry may help/i);
    expect(fetch).toHaveBeenCalledTimes(1);
  }
});

const leave = linkedinPackages.flatMap(pkg => pkg.tools).find(t => t.name === 'leave_linkedin_group')!;
const left = {
  ...envelope, action: 'leave-group',
  result: { status: 'left', group_ln_id: args.group_ln_id, activity_log: { sid: 'log', status: 'success', action_type: 'leave_group' } },
};

it('returns a confirmed leave receipt and treats unrelated or lost receipts as unknown', async () => {
  for (const body of [left, envelope, { ...left, item: { sid: 'another-account' } },
    { ...left, result: { ...left.result, group_ln_id: '123' } },
    { ...left, result: { ...left.result, status: 'joined' } }, null]) {
    const fetch = vi.fn().mockResolvedValue(body ? Response.json(body) : new Response(null, { status: 504 }));
    vi.stubGlobal('fetch', fetch);
    const result = await dispatch({ ...ctx, tool: leave, scope: { ...ctx.scope, mountPath: '/mcp/linkedin/groups' } });
    if (body === left) expect(result.structuredContent).toEqual(left);
    else {
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Check the group in LinkedIn');
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  }
});

it('serves both group actions on groups and keeps the existing join tool on network', () => {
  expect([...mountToolNames('/mcp/linkedin/groups')].sort()).toEqual(['get_linkedin_group_members', 'get_my_linkedin_group_connections', 'leave_linkedin_group', 'request_join_linkedin_group', 'withdraw_linkedin_group_request']);
  expect(mountToolNames('/mcp/linkedin/network')).toContain('request_join_linkedin_group');
  expect(mountToolNames('/mcp/linkedin/network')).not.toContain('leave_linkedin_group');
});
