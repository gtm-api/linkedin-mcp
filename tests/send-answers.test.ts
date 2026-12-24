import { describe, expect, it } from 'vitest';
import type { ToolDefinition } from '@gtm/mcp-runtime/types';
import { buildRegistry, fieldsOf, resolveMounts } from '@gtm/mcp-runtime';
import { registerFacadeTools } from '@gtm/mcp-runtime/facade';
import { linkedinPackages } from '@gtm/mcp-linkedin';
import { idPackages } from '@gtm/mcp-id';
import { emailPackages } from '@gtm/mcp-email';
import { orchestrationPackages } from '@gtm/mcp-orchestration';
import { supportPackages } from '@gtm/mcp-support';
import { MOUNTS } from '@gtm/mcp-worker/src/mounts.config';

// What a send answers about itself is in the reference, field by field.
//
// Two answers of a send are facts its caller has to act on: an invitation went out
// without the note it was given, and a reply did or did not spend the day's limit. The
// `result` of a send was an open object in the output schema, which holds against any
// body, so the public reference and an agent could miss such a field for months and
// every gate stayed green. The bodies below are `result` blocks as the services print
// them (gtm.service.linkedin 2b93e996, gtm.service.email a4c07cc), and each key of theirs
// has to be a field the schema declares and describes.

const tools: ToolDefinition[] = [...linkedinPackages, ...emailPackages].flatMap((pkg) => pkg.tools);

const ANSWERS: Array<{ tool: string; when: string; result: Record<string, unknown> }> = [
  {
    tool: 'send_linkedin_connection_request',
    when: 'the note could not go and the invitation went without it',
    result: { sent_at: '2026-12-23T09:00:02+00:00', note_fallback_used: true, note_fallback_reason: 'note_allowance_spent', target_resolved_via: null },
  },
  {
    tool: 'send_linkedin_connection_request',
    when: 'a repeat of that invitation',
    result: { sent_at: '2026-12-23T09:00:02+00:00', note_fallback_used: true, note_fallback_reason: null, target_resolved_via: null, idempotent_replay: true, content_differs: false },
  },
  ...['send_linkedin_message', 'send_linkedin_voice_message', 'send_linkedin_sales_nav_message'].flatMap((tool) => [
    { tool, when: 'a reply that spent no limit', result: { target_resolved_via: null, limit_exempt: true } },
    { tool, when: 'a repeat of a reply whose flag was not honoured', result: { idempotent_replay: true, content_differs: false, target_resolved_via: null, limit_exempt: false } },
    { tool, when: 'a message without the flag, to a person named by a slug', result: { target_resolved_via: 'ledger' } },
  ]),
  {
    tool: 'send_email_message',
    when: 'a reply that spent no limit',
    result: {
      activity_log: { sid: 'em_al_iO3hHIhsUFGk', action_type: 'send_attempt', status: 'success', reason: null },
      suppressed_recipients: [], limit_exempt: true, idempotent_replay: false,
    },
  },
];

describe('the answer of a send is in the reference, field by field', () => {
  it.each(ANSWERS)('$tool: $when', ({ tool, result }) => {
    const definition = tools.find((candidate) => candidate.name === tool);
    const schema = fieldsOf(definition?.outputSchema)?.result;
    expect(schema?.safeParse(result).error?.issues ?? []).toEqual([]);

    const declared = fieldsOf(schema) ?? {};
    const silent = Object.keys(result).filter((key) => !declared[key]?.description);
    expect(silent, `${tool} answers these fields and its output schema does not say what they mean`).toEqual([]);
  });
});

it('a day of get_email_accounts_daily_sends tells the replies outside the limit apart', () => {
  const definition = tools.find((candidate) => candidate.name === 'get_email_accounts_daily_sends');
  const day = { date: '2026-11-04', email_account_sid: 'em_ac_A1b2C3d4E5f6', sent: 40, bounced: 0, limit_exempt: 3 };
  // The parse drops a key the schema does not know, so the day comes back whole only when each of its keys is declared.
  expect(fieldsOf(definition?.outputSchema)?.items.parse([day])).toEqual([day]);
});

const REPLY_SENDS = ['send_linkedin_message', 'send_linkedin_voice_message', 'send_linkedin_sales_nav_message'];

it.each([...REPLY_SENDS, 'send_email_message'])('%s: limit_exempt says which way round it is', (tool) => {
  const definition = tools.find((candidate) => candidate.name === tool);
  const meaning = fieldsOf(fieldsOf(definition?.outputSchema)?.result)?.limit_exempt?.description;
  expect(meaning).toMatch(/true: [^.]*spent no/);
  expect(meaning).toMatch(/false: [^.]*counted/);
});

// What an agent reads before it calls.
//
// On the unified endpoint, the address most agents mount, a tool is its description plus the
// names and types of its arguments: the text of a field never gets there, nor does the output
// schema. So what a send costs an agent that does not know it has to stand in the description.
// The words are asked of the facade itself, over the mounts the worker serves.

type Facade = Parameters<typeof registerFacadeTools>;
type Listing = { pacing?: string; tools: Array<{ name: string; description: string; params: string[] }> };

const registry = buildRegistry([...linkedinPackages, ...idPackages, ...orchestrationPackages, ...emailPackages, ...supportPackages]);
const facade = registerFacadeTools(
  { registerTool: () => undefined } as unknown as Facade[0],
  resolveMounts(registry, MOUNTS).filter((mount) => mount.config.facade !== 'toolsets'),
  registry,
  {} as Facade[3],
  () => Promise.reject(new Error('a listing dispatches nothing')),
);
const listingOf = async (toolset: string) => (await facade.get('get_toolset_tools')!({ toolset, verbose: true })).structuredContent as Listing;

const READ_BEFORE_THE_CALL: Array<{ toolset: string; tool: string; argument?: string; says: Array<[string, RegExp]> }> = [
  ...REPLY_SENDS.map((tool) => ({
    toolset: 'linkedin.messaging',
    tool,
    argument: 'reply_to_inbound',
    says: [
      ['when the flag is for', /a person who wrote in the (named )?thread in the last 30 days/],
      ['what an ignored flag does', /ignored and the message counts/],
      ['how a refusal shows an ignored flag', /429 (with cause )?held or daily_saturation/],
    ] satisfies Array<[string, RegExp]>,
  })),
  {
    toolset: 'linkedin.network',
    tool: 'send_linkedin_connection_request',
    argument: 'allow_no_note_fallback',
    says: [
      ['the refusal without the fallback', /422 note_allowance_spent/],
      ['what the fallback does', /allow_no_note_fallback true a note that cannot go is left out and the invitation goes/],
    ],
  },
  {
    toolset: 'orchestration.mass-actions',
    tool: 'preview_mass_action',
    says: [
      ['the fallback of a run', /allow_no_note_fallback true/],
      ['what a run without it does', /without the flag that item fails/],
    ],
  },
  {
    toolset: 'orchestration.mass-actions',
    tool: 'retry_mass_action_items',
    says: [['that a retry does not help a refused note', /refused for its note fails again until the month turns/]],
  },
  {
    toolset: 'linkedin.account-monitor',
    tool: 'search_linkedin_account_quota_hits',
    says: [['where a lock that stands now is asked for', /NOT for "is this account locked now"[^.]*search_linkedin_account_smart_limits/]],
  },
  {
    toolset: 'linkedin.accounts',
    tool: 'search_linkedin_account_smart_limits',
    says: [['how to ask what LinkedIn has locked now', /locked now, until when" \(linkedin_quota_hit_till: \{ gt: "<now>" \}\)/]],
  },
  {
    toolset: 'email.messaging',
    tool: 'send_email_message',
    argument: 'reply_to_inbound',
    says: [
      ['when the flag is for', /everybody in to wrote in the thread in the last 30 days/],
      ['what an ignored flag does', /ignored and the mail counts/],
      ['how a refusal shows an ignored flag', /409 daily_limit_exceeded with retry_after/],
    ],
  },
];

describe('what an agent reads before it calls', () => {
  it.each(READ_BEFORE_THE_CALL.flatMap(({ says, ...where }) => says.map(([what, words]) => ({ ...where, what, words }))))(
    '$tool: $what',
    async ({ toolset, tool, argument, words }) => {
      const listed = (await listingOf(toolset)).tools.find((candidate) => candidate.name === tool);
      expect(listed?.description).toMatch(words);
      if (argument) expect(listed?.params).toContain(argument);
    },
  );

  it.each([
    ['linkedin.messaging', 'reply_to_inbound'],
    ['linkedin.network', 'allow_no_note_fallback'],
    ['orchestration.mass-actions', 'allow_no_note_fallback'],
    ['email.messaging', 'everybody in to'],
  ])('the line of %s in list_toolsets names %s', async (toolset, words) => {
    const { toolsets } = (await facade.get('list_toolsets')!({})).structuredContent as { toolsets: Array<{ toolset: string; description: string }> };
    expect(toolsets.find((candidate) => candidate.toolset === toolset)?.description).toContain(words);
  });

  it('the pacing note tells our wait from a refusal of LinkedIn, and does not hold a freed reply', async () => {
    const { pacing } = await listingOf('linkedin.messaging');
    expect(pacing).toMatch(/linkedin_strike[^.]*again/);
    expect(pacing).toMatch(/remaining_today 0[^.]*reply_to_inbound/);
  });
});
