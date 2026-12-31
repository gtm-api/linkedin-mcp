// Entity: Calendar Connect Link (gtm.service.calendars), the hosted link a
// person connects a calendar through
// Source of truth: product/research/gtm.service.calendars/entities/calendar_connect_links.md
// Format: registry v2. 3 definitions (the calendar-connect-links route group),
// all served on calendars.accounts beside request_calendar_account_connect_link,
// which makes a link, and reconnect_calendar_account, which makes the reconnect
// link of an account. A link connects one calendar and is then used.

import { z } from 'zod';
import type { ToolDefinition } from '@gtm/mcp-runtime/types';
import { McpActionResponse, McpGetResponse, McpSearchResponse } from '@gtm/mcp-shared';
import { CalendarAccountProvider, CalendarConnectLink } from '../domains';
import { calendarsCommon, calendarsRoute, oneOf, RO, searchInput, sid, str, when } from '../shared';

const CalendarConnectLinkFilter = z.object({
  sid: str(['eq', 'in']),
  provider: oneOf(CalendarAccountProvider, ['eq', 'in', 'is_null']).describe('{ is_null: true }: the links that leave the pick to the person.'),
  calendar_account_sid: str(['eq', 'in', 'is_null']).describe("{ eq: cl_ac_... }: an account's reconnect links; { is_null: true }: the links for a new account."),
  client_reference: str(['eq', 'in']).describe('Your own id of the link, exact.'),
  created_at: when(),
  expires_at: when(),
}).partial();

const base = { service: 'calendars', entity: 'calendar_connect_links', mount: 'calendars.accounts' } as const;

export const calendarConnectLinksTools: ToolDefinition[] = [
  {
    ...base,
    name: 'search_calendar_connect_links',
    description:
      'List the hosted connect links of the workspace: each with its connect_url, status (active, expired, used, revoked), expires_at, what it connects (a provider or the person\'s pick, the account of a reconnect link) and, once used, the account it connected (connected_calendar_account_sid).',
    toolClass: 'typical',
    route: calendarsRoute('POST', '/api/calendar-connect-links/search'),
    operation: 'search',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    inputSchema: searchInput(CalendarConnectLinkFilter, z.enum(['created_at', 'expires_at'])),
    outputSchema: McpSearchResponse(CalendarConnectLink),
    annotations: { title: 'Search calendar connect links', ...RO },
  },
  {
    ...base,
    name: 'get_calendar_connect_link',
    description:
      'Read one hosted connect link by sid: its connect_url, status and expires_at, and, once a person finished it, the calendar account it connected (connected_calendar_account_sid). The way to learn what came of a link you sent.',
    toolClass: 'trivial',
    route: calendarsRoute('GET', '/api/calendar-connect-links/{sid}'),
    operation: 'get',
    envelope: 'get',
    availability: 'ga',
    dangerous: false,
    inputSchema: z.object({ sid: sid('cl_cl_'), ...calendarsCommon }),
    outputSchema: McpGetResponse(CalendarConnectLink),
    annotations: { title: 'Get calendar connect link', ...RO },
  },
  {
    ...base,
    name: 'revoke_calendar_connect_link',
    description:
      'Cancel a connect link: its page and every sign-in started through it stop at once. It never opens again; a new one is request_calendar_account_connect_link. A link that already connected a calendar cannot be cancelled (409 connect_link_used).',
    toolClass: 'typical',
    route: calendarsRoute('POST', '/api/calendar-connect-links/{sid}/revoke'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ sid: sid('cl_cl_'), ...calendarsCommon }),
    outputSchema: McpActionResponse(CalendarConnectLink, z.object({
      already_revoked: z.boolean().describe('true: the link was revoked before this call, and nothing changed.'),
    })),
    annotations: { title: 'Revoke calendar connect link', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
];
