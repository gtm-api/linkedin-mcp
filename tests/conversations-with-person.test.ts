import { expect, it } from 'vitest';
import { linkedinPackages } from '@gtm/mcp-linkedin';
import { mountToolNames } from './e2e/registry';

it('keeps false and unknown distinct in conversation filters', () => {
  const tool = linkedinPackages.flatMap(pkg => pkg.tools).find(t => t.name === 'search_linkedin_conversations')!;
  for (const filter of [
    { is_sponsored: { eq: false }, can_reply: { eq: true } },
    { is_sponsored: { is_null: true }, can_reply: { ne: false } },
  ]) {
    expect(tool.inputSchema.parse({ filter })).toMatchObject({ filter });
  }
  expect(tool.inputSchema.safeParse({ filter: { can_reply: { eq: 'false' } } }).success).toBe(false);
});

it('rejects search-only flags on account metrics instead of silently dropping them', () => {
  const tool = linkedinPackages.flatMap(pkg => pkg.tools).find(t => t.name === 'get_linkedin_conversations_metrics')!;
  const period = { from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' };
  const filter = { linkedin_account_sid: { eq: 'ln_ac_convmetric0a' } };
  expect(tool.inputSchema.safeParse({ period, filter }).success).toBe(true);
  expect(tool.inputSchema.safeParse({ period, filter: {} }).success).toBe(false);
  for (const field of ['can_reply', 'is_sponsored']) {
    expect(tool.inputSchema.safeParse({ period, filter: { ...filter, [field]: { eq: false } } }).success).toBe(false);
  }
});

it('serves the live person lookup separately from stored conversation search', () => {
  const name = 'get_linkedin_conversations_with_person';
  expect([...mountToolNames('/mcp/linkedin/conversations')]).toEqual([name]);
  const messaging = mountToolNames('/mcp/linkedin/messaging');
  expect(messaging).toContain('search_linkedin_conversations');
  expect(messaging).not.toContain(name);

  const tool = linkedinPackages.flatMap(pkg => pkg.tools).find(t => t.name === name)!;
  expect(tool.route).toMatchObject({ method: 'POST', pathTemplate: '/api/linkedin-conversations/get-with-person' });
  expect(tool.pacedBucket).toBe('self_account_sync');
  expect(tool.envelope).toBe('search');
  const args = { linkedin_account_sid: 'ln_ac_aaaaaaaaaaaa', ln_id: 'ACoAARecipient' };
  expect(tool.inputSchema.parse(args)).toEqual(args);
  expect(tool.inputSchema.safeParse({ ln_id: args.ln_id }).success).toBe(false);
});

it('keeps the recipient resolution receipt even when there are no matches', () => {
  const tool = linkedinPackages.flatMap(pkg => pkg.tools).find(t => t.name === 'get_linkedin_conversations_with_person')!;
  const empty = {
    success: true, operation: 'search', items: [], applied_filters: {}, includes: [],
    pagination: { next_cursor: null, has_more: false, total_count: 0 },
    meta: { trace_id: 'test', span_id: '0123456789abcdef', timestamp: '2026-12-10T00:00:00Z', duration_ms: 1 },
  };
  for (const via of [null, 'ledger', 'corpus', 'browser']) {
    expect(tool.outputSchema.parse({ ...empty, target_resolved_via: via })).toHaveProperty('target_resolved_via', via);
  }
  expect(tool.outputSchema.safeParse(empty).success).toBe(false);
});
