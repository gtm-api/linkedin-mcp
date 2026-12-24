import { describe, expect, it } from 'vitest';
import type { ToolDefinition } from '@gtm/mcp-runtime/types';
import { fieldsOf } from '@gtm/mcp-runtime';
import { linkedinPackages } from '@gtm/mcp-linkedin';

// What a send answers about itself is in the reference, field by field.
//
// Two answers of a send are facts its caller has to act on: an invitation went out
// without the note it was given, and a reply did or did not spend the day's limit. The
// `result` of a send was an open object in the output schema, which holds against any
// body, so the public reference and an agent could miss such a field for months and
// every gate stayed green. The bodies below are `result` blocks as the service prints
// them (gtm.service.linkedin 2b93e996), and each key of theirs has to be a field the
// schema declares and describes.

const tools: ToolDefinition[] = linkedinPackages.flatMap((pkg) => pkg.tools);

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
