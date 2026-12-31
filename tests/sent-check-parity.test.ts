import { describe, it, expect } from 'vitest';
import type { ToolDefinition } from '@gtm/mcp-runtime/types';
import { linkedinPackages } from '@gtm/mcp-linkedin';
import { idPackages } from '@gtm/mcp-id';
import { emailPackages } from '@gtm/mcp-email';
import { calendarsPackages } from '@gtm/mcp-calendars';
import { orchestrationPackages } from '@gtm/mcp-orchestration';
import { supportPackages } from '@gtm/mcp-support';

// Sent-check gate (2026-11-11).
//
// A send that carries the caller's client_reference has a tool that answers what
// it came to without sending, and a send this worker's fuse cut is in doubt, not
// failed. The timeout answer hands the caller that call, filled with the send's
// own account and key (error-map.ts timeoutAdvice), and it can only name what the
// definition declares in `sentCheck`. So every keyed send declares one, and each
// is a call a caller can really make: a served tool that asks by the account and
// the key, with fixed arguments its own schema takes. The account travels in the
// field the service names it with: linkedin_account_sid by default,
// email_account_sid on the email send (sentCheck.accountKey, 2026-11-13).

const tools: ToolDefinition[] = [...linkedinPackages, ...idPackages, ...orchestrationPackages, ...emailPackages, ...calendarsPackages, ...supportPackages].flatMap(
  (pkg) => pkg.tools,
);
/** The field a send and its check name the account with. */
const accountKeyOf = (send: ToolDefinition): string => send.sentCheck?.accountKey ?? 'linkedin_account_sid';
/** A well-formed sid for that field, by its prefix. */
const SAMPLE_ACCOUNT: Record<string, string> = {
  linkedin_account_sid: 'ln_ac_aaaaaaaaaaaa',
  email_account_sid: 'em_ac_aaaaaaaaaaaa',
};
const byName = new Map(tools.map((tool) => [tool.name, tool]));
const takes = (tool: ToolDefinition, key: string): boolean => key in (tool.inputSchema.shape ?? {});
const required = (tool: ToolDefinition, key: string): boolean =>
  takes(tool, key) && !(tool.inputSchema.shape[key] as { isOptional(): boolean }).isOptional();

// A send is an outward write (the preview gate's dangerous) that takes a key.
// The endorsement verbs take a client_reference since 2026-11-12, but not as a
// send's key: it keys the resolve read of a slug-only target and rides their
// activity log rows, and an endorsement keeps no send outcome a check could
// answer (a repeated call endorses again, a no-op on LinkedIn). Outward writes
// with a key that are not sends.
const KEYED_NOT_SENDS = new Set(['endorse_linkedin_account_skill', 'endorse_linkedin_account_skill_by_id', 'unendorse_linkedin_account_skill']);
const keyedSends = tools.filter((tool) => tool.dangerous && takes(tool, 'client_reference') && !KEYED_NOT_SENDS.has(tool.name));
const declared = tools.filter((tool) => tool.sentCheck !== undefined);

describe('sentCheck', () => {
  it('is declared on every keyed send', () => {
    expect(keyedSends.length).toBeGreaterThan(0);
    expect(keyedSends.filter((tool) => tool.sentCheck === undefined).map((tool) => tool.name)).toEqual([]);
  });

  it('is declared on keyed sends only', () => {
    expect(declared.filter((tool) => !keyedSends.includes(tool)).map((tool) => tool.name)).toEqual([]);
  });

  it('names a served tool that asks by the account and the key, and sends nothing itself', () => {
    const wrong = declared.flatMap((send) => {
      const check = byName.get(send.sentCheck!.tool);
      if (!check) return [`${send.name}: ${send.sentCheck!.tool} is not in the registry`];
      const problems: string[] = [];
      if ((check.surface ?? 'both') !== 'both' || check.availability !== 'ga') problems.push('is not served');
      if (!required(check, accountKeyOf(send))) problems.push(`does not take ${accountKeyOf(send)}`);
      if (!takes(check, 'client_reference')) problems.push('does not take client_reference');
      if (check.dangerous || check.sentCheck) problems.push('is a send of its own');
      return problems.map((problem) => `${send.name}: ${check.name} ${problem}`);
    });

    expect(wrong).toEqual([]);
  });

  it('can be filled from the send: the send requires the account the check asks by', () => {
    expect(declared.filter((send) => !required(send, accountKeyOf(send))).map((send) => send.name)).toEqual([]);
  });

  it('carries fixed arguments the check tool accepts as they are filled in', () => {
    const refused = declared.flatMap((send) => {
      const check = byName.get(send.sentCheck!.tool)!;
      const call = { [accountKeyOf(send)]: SAMPLE_ACCOUNT[accountKeyOf(send)], client_reference: 'key-1', ...send.sentCheck!.args };
      const parsed = check.inputSchema.safeParse(call);
      return parsed.success ? [] : [`${send.name}: ${parsed.error.issues.map((issue) => issue.path.join('.') + ' ' + issue.message).join('; ')}`];
    });

    expect(refused).toEqual([]);
  });

  it('points a keyless send at a served search of the same account field', () => {
    const wrong = declared.flatMap((send) => {
      const name = send.sentCheck!.activityLogTool ?? 'search_linkedin_account_activity_log';
      const log = byName.get(name);
      if (!log) return [`${send.name}: ${name} is not in the registry`];
      const filter = (log.inputSchema.shape.filter as { unwrap?: () => { shape?: Record<string, unknown> } } | undefined);
      const filterShape = (filter?.unwrap?.() ?? filter) as { shape?: Record<string, unknown> } | undefined;
      const problems: string[] = [];
      if ((log.surface ?? 'both') !== 'both' || log.operation !== 'search') problems.push('is not a served search');
      if (!filterShape?.shape || !(accountKeyOf(send) in filterShape.shape)) problems.push(`does not filter by ${accountKeyOf(send)}`);
      return problems.map((problem) => `${send.name}: ${name} ${problem}`);
    });

    expect(wrong).toEqual([]);
  });

  // check_linkedin_posting_sent asks "by the client_reference and its verb", and
  // the verb is the send's own route: comment, create-post, repost.
  it('asks the posting check by the verb of the send route', () => {
    const posting = declared.filter((send) => send.sentCheck!.tool === 'check_linkedin_posting_sent');

    expect(posting.length).toBeGreaterThan(0);
    expect(
      posting
        .filter((send) => send.sentCheck!.args?.verb !== send.route.pathTemplate.split('/').pop())
        .map((send) => `${send.name}: ${send.sentCheck!.args?.verb}`),
    ).toEqual([]);
  });
});
