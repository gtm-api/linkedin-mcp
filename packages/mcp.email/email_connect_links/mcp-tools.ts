// Entity: Email Connect Link (gtm.service.email), the hosted connect link a
// mailbox's owner signs in through
// Source of truth: product/research/gtm.service.email/entities/email_connect_links.md
// Format: registry v2. 5 definitions (the email-connect-links route group), all
// served on email.accounts beside request_email_account_connect_link.
//
// A link is a record with a lifecycle since 2026-11-27 (the founder: it lives
// days, its term is chosen when it is made and extended without changing it, it
// can be replaced and cancelled). The create is request_email_account_connect_link
// on email-accounts, and reconnect_email_account makes the reconnect link of a
// mailbox on the same path; this package lists, reads and lives them out.
//
// Per route, what an agent gets and why:
//   search, get  served. connect_url is a bearer URL, answered to whoever may
//                manage mailboxes, the permission that makes a link.
//   extend       served. The same URL lives longer.
//   renew        served, dangerous: the old URL stops, and every sign-in started
//                through it.
//   revoke       served, dangerous: the link stops for good.

import { z } from 'zod';
import type { ToolDefinition } from '@gtm/mcp-runtime/types';
import { McpActionResponse, McpGetResponse, McpSearchResponse } from '@gtm/mcp-shared';
import { EmailConnectLink, EmailConnectLinkStatus } from '../domains';
import { ConnectLinkTtlHours, emailCommon, emailRoute, oneOf, RO, searchInput, sid, str, when } from '../shared';

const EmailConnectLinkFilter = z.object({
  sid: str(['eq', 'in']),
  status: oneOf(EmailConnectLinkStatus, ['eq', 'in'])
    .describe('Read off the row: { eq: active } for the links that open now, { in: [active, expired] } for the ones extend and renew still take.'),
  provider: str(['eq', 'in', 'is_null']).describe('google, microsoft or imap_smtp; { is_null: true }: the links that leave the pick to the owner.'),
  email_account_sid: str(['eq', 'in', 'is_null']).describe("{ eq: em_ac_... }: a mailbox's reconnect links; { is_null: true }: the links for a new mailbox."),
  client_reference: str(['eq', 'in']).describe('Your own id of the link, exact.'),
  created_at: when(),
  expires_at: when(),
}).partial();

const LifeInput = z.object({
  sid: sid('em_cl_'),
  ttl_hours: ConnectLinkTtlHours,
  ...emailCommon,
});

const base = { service: 'email', entity: 'email_connect_links', mount: 'email.accounts' } as const;

export const emailConnectLinksTools: ToolDefinition[] = [
  {
    ...base,
    name: 'search_email_connect_links',
    description:
      'List the hosted connect links of an email server, the ones request_email_account_connect_link and reconnect_email_account made: each with its connect_url, status (active, expired, used, revoked), expires_at, the last time its page was opened and, once used, the mailbox it connected. Filter by status, provider, email_account_sid (the reconnect links of a mailbox), client_reference or the dates; newest first by default. Use it to find a link a person says does not open, then extend, renew or revoke it. page_size 0 answers the total alone. Requires can_manage_email_accounts.',
    toolClass: 'typical',
    route: emailRoute('POST', '/api/email-connect-links/search'),
    operation: 'search',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    inputSchema: searchInput(EmailConnectLinkFilter, z.enum(['created_at', 'expires_at']), undefined, 200),
    outputSchema: McpSearchResponse(EmailConnectLink),
    annotations: { title: 'Search email connect links', ...RO },
  },
  {
    ...base,
    name: 'get_email_connect_link',
    description:
      'Read one hosted connect link by sid: its connect_url, status and expires_at, what it connects (the provider or the owner\'s pick, the mailbox of a reconnect link, the sign-in application, the backfill), the last time its page was opened, and the mailbox it connected once used. A link of another team answers 403; a sid unknown on this email server, 404. Requires can_manage_email_accounts.',
    toolClass: 'trivial',
    route: emailRoute('GET', '/api/email-connect-links/{sid}'),
    operation: 'get',
    envelope: 'get',
    availability: 'ga',
    dangerous: false,
    inputSchema: z.object({ sid: sid('em_cl_'), ...emailCommon }),
    outputSchema: McpGetResponse(EmailConnectLink),
    annotations: { title: 'Get email connect link', ...RO },
  },
  {
    ...base,
    name: 'extend_email_connect_link',
    description:
      'Give a connect link more time and keep its URL: it lives ttl_hours from now (1 to 720, default 168, 7 days), whether it is active or already expired, so the person who holds it can open it again. A sign-in started on its page before the call still ends at the old end; Try again on that page starts one under the new end. A link that connected a mailbox answers 409 connect_link_used, a revoked one 409 connect_link_revoked: request a new link instead. Requires can_manage_email_accounts.',
    toolClass: 'typical',
    route: emailRoute('POST', '/api/email-connect-links/{sid}/extend'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: LifeInput,
    outputSchema: McpActionResponse(EmailConnectLink, z.object({}).passthrough()),
    annotations: { title: 'Extend email connect link', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    ...base,
    name: 'renew_email_connect_link',
    description:
      'Replace the URL of a connect link: item.connect_url is a new link living ttl_hours from now (1 to 720, default 168, 7 days), and the old URL stops at once, with every sign-in started through it. What the link connects stays as it was (provider, mailbox, application, client_reference). Use it when the old URL reached the wrong person; to give the same URL more time, extend_email_connect_link. A used link answers 409 connect_link_used, a revoked one 409 connect_link_revoked. Through MCP the first call only previews. Requires can_manage_email_accounts.',
    toolClass: 'typical',
    route: emailRoute('POST', '/api/email-connect-links/{sid}/renew'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    massAction: false,
    scheduleRequired: false,
    inputSchema: LifeInput,
    outputSchema: McpActionResponse(EmailConnectLink, z.object({}).passthrough()),
    annotations: { title: 'Renew email connect link', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    ...base,
    name: 'revoke_email_connect_link',
    description:
      'Cancel a connect link: its page and every sign-in started through it stop at once, and whoever opens it reads that it was cancelled. It never opens again; a new one is request_email_account_connect_link. A link that already connected a mailbox answers 409 connect_link_used: act on the mailbox instead (disconnect_email_account, delete_email_account). Revoking a revoked link changes nothing and answers result.already_revoked true. Through MCP the first call only previews. Requires can_manage_email_accounts.',
    toolClass: 'typical',
    route: emailRoute('POST', '/api/email-connect-links/{sid}/revoke'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ sid: sid('em_cl_'), ...emailCommon }),
    outputSchema: McpActionResponse(EmailConnectLink, z.object({
      already_revoked: z.boolean().describe('true: the link was revoked before this call, and nothing changed.'),
    })),
    annotations: { title: 'Revoke email connect link', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
];
