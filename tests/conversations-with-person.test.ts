import { expect, it } from 'vitest';
import { linkedinPackages } from '@gtm/mcp-linkedin';
import { mountToolNames } from './e2e/registry';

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
