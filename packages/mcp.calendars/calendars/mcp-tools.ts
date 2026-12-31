// Entity: Calendar (gtm.service.calendars), one calendar of a connected account
// Source of truth: product/research/gtm.service.calendars/entities/calendars.md
// Format: registry v2. 5 definitions (the calendars route group), all served on
// calendars.accounts; search_calendars rides on calendars.events too, where an
// event names the calendar it is written into.

import { z } from 'zod';
import type { ToolDefinition } from '@gtm/mcp-runtime/types';
import { McpCascadeDeleteResponse, McpCreateResponse, McpGetResponse, McpSearchResponse, McpUpdateResponse } from '@gtm/mcp-shared';
import { Calendar, CalendarAccessRole, CalendarAccount, WriteResult } from '../domains';
import { calendarsCommon, calendarsRoute, flag, oneOf, RO, searchInput, sid, str, when, WRITE_OPEN } from '../shared';

const CalendarFilter = z.object({
  sid: str(['eq', 'in']),
  calendar_account_sid: str(['eq', 'in']),
  is_primary: flag().describe("{ eq: true }: the account's main calendar, the one new events usually go into."),
  is_read_only: flag().describe('{ eq: false }: the calendars the account can write events into.'),
  is_busy_relevant: flag(),
  access_role: oneOf(CalendarAccessRole),
  q: z.string().max(255).optional().describe('A part of the name.'),
  created_at: when(),
  updated_at: when(),
  deleted_at: when(['is_null', 'gte', 'lte']),
}).partial();

const CalendarIncluded = z.object({ calendar_account: CalendarAccount.optional() }).passthrough();

const Color = z.string().regex(/^#[0-9a-fA-F]{6}$/).describe('#RRGGBB.');

const base = { service: 'calendars', entity: 'calendars', mount: 'calendars.accounts' } as const;

export const calendarsTools: ToolDefinition[] = [
  {
    ...base,
    name: 'search_calendars',
    description:
      'List the calendars of the connected accounts: each with its name, time zone, whether the account can write into it (is_read_only), whether it is the main one (is_primary) and whether its events count as the person\'s busy time (is_busy_relevant). Filter by calendar_account_sid to see one account\'s calendars; { is_read_only: { eq: false } } gives the ones an event can be created in.',
    toolClass: 'typical',
    route: calendarsRoute('POST', '/api/calendars/search'),
    operation: 'search',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    inputSchema: searchInput(CalendarFilter, z.enum(['name', 'created_at']), z.enum(['calendar_account'])),
    outputSchema: McpSearchResponse(Calendar, CalendarIncluded),
    annotations: { title: 'Search calendars', ...RO },
  },
  {
    ...base,
    name: 'get_calendar',
    description: 'Read one calendar by sid. include: ["calendar_account"] adds the account it belongs to.',
    toolClass: 'trivial',
    route: calendarsRoute('GET', '/api/calendars/{sid}'),
    operation: 'get',
    envelope: 'get',
    availability: 'ga',
    dangerous: false,
    inputSchema: z.object({ sid: sid('cl_cd_'), include: z.array(z.enum(['calendar_account'])).optional(), ...calendarsCommon }),
    outputSchema: McpGetResponse(Calendar, CalendarIncluded),
    annotations: { title: 'Get calendar', ...RO },
  },
  {
    ...base,
    name: 'create_calendar',
    description:
      'Create a new calendar in a connected account, at its provider: it appears in the person\'s own calendar app. The account has to be active and its provider has to allow it (capabilities.calendar_crud).',
    toolClass: 'typical',
    route: calendarsRoute('POST', '/api/calendars'),
    operation: 'create',
    envelope: 'create',
    availability: 'ga',
    dangerous: false,
    inputSchema: z.object({
      calendar_account_sid: sid('cl_ac_'),
      name: z.string().min(1).max(255),
      description: z.string().max(4096).nullable().optional(),
      time_zone: z.string().nullable().optional().describe('IANA time zone, e.g. Europe/Berlin.'),
      color: Color.nullable().optional(),
      ...calendarsCommon,
    }),
    outputSchema: McpCreateResponse(Calendar).extend({ result: WriteResult.optional() }),
    requestExample: { calendar_account_sid: 'cl_ac_Ab3dE6gH9jK2', name: 'Demos', time_zone: 'Europe/Berlin' },
    annotations: { title: 'Create calendar', ...WRITE_OPEN },
  },
  {
    ...base,
    name: 'update_calendar',
    description:
      'Change a calendar: its name, description, time zone and colour are written at the provider (the account has to own the calendar, else 409 calendar_not_owned); is_busy_relevant is this service\'s own setting, whether the calendar\'s events count as the person\'s busy time in free-busy and availability.',
    toolClass: 'typical',
    route: calendarsRoute('PATCH', '/api/calendars/{sid}'),
    operation: 'update',
    envelope: 'update',
    availability: 'ga',
    dangerous: false,
    inputSchema: z.object({
      sid: sid('cl_cd_'),
      name: z.string().min(1).max(255).optional(),
      description: z.string().max(4096).nullable().optional(),
      time_zone: z.string().nullable().optional(),
      color: Color.nullable().optional(),
      is_busy_relevant: z.boolean().optional(),
      ...calendarsCommon,
    }),
    outputSchema: McpUpdateResponse(Calendar).extend({ result: WriteResult.optional() }),
    annotations: { title: 'Update calendar', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    ...base,
    name: 'delete_calendar',
    description:
      'Delete a calendar at its provider, with every event in it, for good: it disappears from the person\'s own calendar app too. The main calendar of an account cannot be deleted (409 delete_blocked), nor one somebody else shared with it (409 calendar_not_owned). cascade.details says how many events went.',
    toolClass: 'typical',
    route: calendarsRoute('DELETE', '/api/calendars/{sid}'),
    operation: 'delete',
    envelope: 'delete_cascade',
    availability: 'ga',
    dangerous: true,
    inputSchema: z.object({ sid: sid('cl_cd_'), ...calendarsCommon }),
    outputSchema: McpCascadeDeleteResponse.extend({ result: WriteResult.optional() }),
    annotations: { title: 'Delete calendar', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
];
