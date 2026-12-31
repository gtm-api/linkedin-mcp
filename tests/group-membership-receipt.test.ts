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
      baseUrls: { linkedin: 'https://backend.invalid', id: '', email: '', calendars: '', support: '', orchestration: '' },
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

it('counts a supplementary character once in a private group member message', () => {
  const opener = linkedinPackages.flatMap(pkg => pkg.tools).find(t => t.name === 'start_linkedin_group_member_conversation')!;
  const body = { linkedin_account_sid: args.sid, group_ln_id: args.group_ln_id, ln_id: 'ACoAAExample' };
  const text = 'x'.repeat(7999) + '\u{1F600}';
  expect(opener.inputSchema.safeParse({ ...body, text }).success).toBe(true);
  expect(opener.inputSchema.safeParse({ ...body, text: text + 'a' }).success).toBe(false);
  expect(opener.inputSchema.safeParse({ ...body, text: ' ' }).success).toBe(false);
});

it('serves the group member opener with its status check and keeps the existing join tool on network', () => {
  expect([...mountToolNames('/mcp/linkedin/groups')].sort()).toEqual([
    'check_linkedin_message_sent', 'get_linkedin_group_members', 'get_my_linkedin_group_connections',
    'invite_linkedin_members_to_group', 'leave_linkedin_group', 'request_join_linkedin_group',
    'start_linkedin_group_member_conversation', 'withdraw_linkedin_group_request',
  ]);
  expect(mountToolNames('/mcp/linkedin/messaging')).not.toContain('start_linkedin_group_member_conversation');
  expect(mountToolNames('/mcp/linkedin/messaging')).toContain('check_linkedin_message_sent');
  expect(mountToolNames('/mcp/linkedin/network')).toContain('request_join_linkedin_group');
  expect(mountToolNames('/mcp/linkedin/network')).not.toContain('leave_linkedin_group');
});

const invite = linkedinPackages.flatMap(pkg => pkg.tools).find(t => t.name === 'invite_linkedin_members_to_group')!;

it('confirms the invitation batch for this request, account, group and set of recipients', async () => {
  const targets = [{ ln_id: 'ACoAA_first' }, { ln_id: 'ACoAA_first' }, { nickname: 'example-member' }];
  const result = {
    success: true, profile_ids: ['ACoAA_first', 'ACoAA_second'], targets_resolved_via: [null, null, 'ledger'], group_ln_id: args.group_ln_id,
    activity_log: { sid: 'log', status: 'success', action_type: 'invite_to_group' },
  };
  const receipt = { ...envelope, action: 'invite-to-group', result, meta: { trace_id: ctx.scope.traceId } };
  const context = { ...ctx, args: { ...args, targets }, tool: invite, scope: { ...ctx.scope, mountPath: '/mcp/linkedin/groups' } };
  for (const body of [receipt, envelope, { ...receipt, operation: 'search' }, { ...receipt, success: undefined },
    { ...receipt, result: { ...result, success: false } }, { ...receipt, meta: { trace_id: 'different-request' } },
    { ...receipt, result: { ...result, group_ln_id: '123' } }, { ...receipt, item: { sid: 'another-account' } },
    { ...receipt, result: { ...result, profile_ids: ['ACoAA_other'] } },
    { ...receipt, result: { ...result, profile_ids: ['ACoAA_first', 'ACoAA_first'] } },
    { ...receipt, result: { ...result, profile_ids: ['ACoAA_first', 'ACoAA_second', 'ACoAA_extra'] } },
    { ...receipt, result: { ...result, targets_resolved_via: [null] } }]) {
    const fetch = vi.fn().mockResolvedValue(Response.json(body));
    vi.stubGlobal('fetch', fetch);
    const response = await dispatch(context);
    if (body === receipt) expect(response.structuredContent).toEqual(receipt);
    else expect(response.isError).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  }

  const matches = (targets: Record<string, string>[], profile_ids: string[], targets_resolved_via: unknown[]) =>
    invite.writeReceipt!.matches({ ...receipt, result: { ...result, profile_ids, targets_resolved_via } }, { ...args, targets }, ctx.scope.traceId);
  expect(matches([{ ln_id: 'ACoAA_first' }, { ln_id: 'ACoAA_second' }], ['ACoAA_first'], [null, null])).toBe(false);
  expect(matches([{ ln_id: 'ACoAA_first' }, { nickname: 'same-person' }], ['ACoAA_first'], [null, 'ledger'])).toBe(true);
  expect(matches([{ ln_id: 'ACwAA_sales' }], ['ACoAA_first'], ['corpus'])).toBe(true);
  const memberA = 'ACoAAAAAAAE' + 'A'.repeat(28);
  const memberB = 'ACoAAAAAAAI' + 'A'.repeat(28);
  for (const nickname of [memberA, `urn:li:fsd_profile:${memberA}`, `https://www.linkedin.com/in/${memberA}/`,
    `https://www.linkedin.com/in/%41${memberA.slice(1)}?trk=test`]) {
    expect(matches([{ nickname }], [memberA], [null])).toBe(true);
    expect(matches([{ nickname }], [memberB], [null])).toBe(false);
  }
  expect(matches([{ nickname: 'ACoAA-example' }], [memberA], ['ledger'])).toBe(true);
});

it('requires a nonblank identifier for each invitation target', () => {
  for (const target of [{}, { nickname: null }, { nickname: '   ' }, { unknown: 'someone' }]) {
    expect(invite.inputSchema.safeParse({ ...args, targets: [target] }).success).toBe(false);
  }
  expect(invite.inputSchema.safeParse({ ...args, targets: [{ nickname: 'example-member' }] }).success).toBe(true);
});
