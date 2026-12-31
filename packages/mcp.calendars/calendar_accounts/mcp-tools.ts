// Entity: Calendar Account (gtm.service.calendars), a person's calendar at
// Google, Microsoft or a CalDAV server, connected to the workspace
// Source of truth: product/research/gtm.service.calendars/entities/calendar_accounts.md
// Format: registry v2. 12 definitions (the calendar-accounts route group).
//
// Per route, what an agent gets and why:
//   search, get, update, delete, disconnect, reconnect, sync   served on calendars.accounts.
//   request-connect-link        served: the way an agent connects any calendar. The
//                               person signs in on the page; no secret passes a model.
//   connect-email-account       served: a mailbox that is already connected gives its
//                               calendar with no second sign-in.
//   create (POST, CalDAV)       REST only: it takes the account's password on every
//                               call, and a password does not pass through a model.
//                               The hosted page of a connect link has the same form.
//   free-busy, availability     served on calendars.events, with the events they read.

import { z } from 'zod';
import type { ToolDefinition } from '@gtm/mcp-runtime/types';
import { McpActionResponse, McpAsyncActionResponse, McpCascadeDeleteResponse, McpCreateResponse, McpGetResponse, McpSearchResponse, McpUpdateResponse, PendingRef } from '@gtm/mcp-shared';
import {
  Calendar, CalendarAccount, CalendarAccountActivityLog, CalendarAccountCredentialsSource, CalendarAccountProvider,
  CalendarAccountStatus, CalendarConnectLink, CalendarEventConferenceProvider,
} from '../domains';
import { calendarsCommon, calendarsRoute, ConnectLinkTtlHours, oneOf, RO, searchInput, sid, str, when } from '../shared';

const CalendarAccountFilter = z.object({
  sid: str(['eq', 'in']),
  provider: oneOf(CalendarAccountProvider, ['eq', 'in']),
  status: oneOf(CalendarAccountStatus).describe('{ eq: active } for the accounts that sync and take writes; { eq: reconnect_required } for the ones a person has to sign in to again.'),
  credentials_source: oneOf(CalendarAccountCredentialsSource, ['eq']),
  email: str(['eq', 'in']).describe("The calendar's address, exact."),
  email_account_sid: str(['eq', 'in', 'is_null']).describe('{ eq: em_ac_... }: the calendar account that rides that mailbox.'),
  client_reference: str(['eq', 'in']).describe('Your own id of the account, exact.'),
  q: z.string().max(255).optional().describe('A part of the address or the display name.'),
  last_events_sync_at: when(),
  connected_at: when(),
  created_at: when(),
  updated_at: when(),
  deleted_at: when(['is_null', 'gte', 'lte']).describe('{ is_null: false }: the deleted accounts too.'),
}).partial();

const CalendarAccountIncluded = z.object({
  calendars: z.array(Calendar).optional(),
}).passthrough();

const SyncConfigInput = z.record(z.enum(['calendars', 'events']), z.object({
  interval_minutes: z.number().int().min(5).max(10080),
})).describe('How often the account is read, in minutes, per kind: calendars (the list, default 360) and events (default 15). A key left out keeps its default.');

const WebhookConfigInput = z.record(z.enum(['calendar-accounts', 'calendars', 'calendar-events']), z.object({
  enabled: z.boolean(),
})).describe("Switches of this account's webhook events, per family. A key left out is on.");

const LinkInput = {
  provider: CalendarAccountProvider.nullable().optional().describe('google, microsoft or caldav. Left out: the page lets the person pick.'),
  success_redirect_url: z.string().url().max(2048).nullable().optional().describe('Where the person lands after the connect, https, on a host this deployment allows. It gets ?calendar_account_sid=...&status=connected.'),
  display_name: z.string().max(255).nullable().optional(),
  client_reference: z.string().max(128).nullable().optional().describe('Your own id of the account the link will make.'),
  ttl_hours: ConnectLinkTtlHours,
};

const Period = {
  calendar_account_sids: z.array(sid('cl_ac_')).min(1).max(10).describe('One to ten accounts, each read with its own calendars that count as busy time.'),
  from: z.string().describe('ISO 8601, the start of the period.'),
  to: z.string().describe('ISO 8601, after from; the period spans 35 days at most.'),
};

const BusySlot = z.object({ from: z.string(), to: z.string() }).passthrough();

const base = { service: 'calendars', entity: 'calendar_accounts', mount: 'calendars.accounts' } as const;
const scheduling = { ...base, mount: 'calendars.events' } as const;

export const calendarAccountsTools: ToolDefinition[] = [
  {
    ...base,
    name: 'search_calendar_accounts',
    description:
      'List the calendar accounts of the workspace: each a person\'s calendar at Google, Microsoft or a CalDAV server, with its status (connecting, active, reconnect_required, disconnected), what its provider can do (capabilities) and when it was last read. Filter by status, provider, address or your own client_reference. include: ["calendars"] adds each account\'s calendars. counts says how many there are by status and provider.',
    toolClass: 'typical',
    route: calendarsRoute('POST', '/api/calendar-accounts/search'),
    operation: 'search',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    inputSchema: searchInput(CalendarAccountFilter, z.enum(['created_at', 'email', 'connected_at', 'last_events_sync_at']), z.enum(['calendars'])),
    outputSchema: McpSearchResponse(CalendarAccount, CalendarAccountIncluded),
    annotations: { title: 'Search calendar accounts', ...RO },
  },
  {
    ...base,
    name: 'get_calendar_account',
    description:
      'Read one calendar account by sid: its status and, for reconnect_required, the reason; whether it holds its own sign-in or rides a mailbox; its capabilities; its sync cadence and webhook switches. include: ["calendars"] adds its calendars.',
    toolClass: 'trivial',
    route: calendarsRoute('GET', '/api/calendar-accounts/{sid}'),
    operation: 'get',
    envelope: 'get',
    availability: 'ga',
    dangerous: false,
    inputSchema: z.object({ sid: sid('cl_ac_'), include: z.array(z.enum(['calendars'])).optional(), ...calendarsCommon }),
    outputSchema: McpGetResponse(CalendarAccount, CalendarAccountIncluded),
    annotations: { title: 'Get calendar account', ...RO },
  },
  {
    ...base,
    name: 'connect_caldav_calendar_account',
    description:
      'Connect a CalDAV calendar (iCloud, Fastmail, Nextcloud, any server) by its address, user name and password: the service finds the account behind the address, checks the sign-in and starts the first read. REST only, because it takes a password: an agent uses request_calendar_account_connect_link, whose page has the same form.',
    toolClass: 'typical',
    surface: 'api',
    route: calendarsRoute('POST', '/api/calendar-accounts'),
    operation: 'create',
    envelope: 'create',
    availability: 'ga',
    dangerous: false,
    inputSchema: z.object({
      caldav: z.object({
        url: z.string().max(2048).describe('The server address, the principal URL or the account\'s mail address: the rest is discovered. https, on the public internet.'),
        username: z.string().max(320),
        password: z.string().max(1024).describe('Most hosts take an application password made for this purpose, not the main one.'),
      }),
      display_name: z.string().max(255).nullable().optional(),
      client_reference: z.string().max(128).nullable().optional(),
      ...calendarsCommon,
    }),
    outputSchema: McpCreateResponse(CalendarAccount),
    annotations: { title: 'Connect CalDAV calendar account', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    ...base,
    name: 'update_calendar_account',
    description:
      'Change a calendar account\'s own settings: display_name, client_reference, the call its new events get by default (default_conference_provider), how often it is read (sync_config) and which of its webhook events are sent (webhook_config). Nothing changes at the provider.',
    toolClass: 'typical',
    route: calendarsRoute('PATCH', '/api/calendar-accounts/{sid}'),
    operation: 'update',
    envelope: 'update',
    availability: 'ga',
    dangerous: false,
    inputSchema: z.object({
      sid: sid('cl_ac_'),
      display_name: z.string().max(255).nullable().optional(),
      client_reference: z.string().max(128).nullable().optional(),
      default_conference_provider: CalendarEventConferenceProvider.nullable().optional().describe('The call a new event gets when it names none: google_meet on a Google account, teams on a Microsoft one. null: none.'),
      sync_config: SyncConfigInput.nullable().optional(),
      webhook_config: WebhookConfigInput.nullable().optional(),
      ...calendarsCommon,
    }),
    outputSchema: McpUpdateResponse(CalendarAccount),
    requestExample: { sid: 'cl_ac_Ab3dE6gH9jK2', sync_config: { events: { interval_minutes: 5 } } },
    annotations: { title: 'Update calendar account', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    ...base,
    name: 'delete_calendar_account',
    description:
      'Delete a calendar account from the workspace: its sign-in is forgotten, its push channels are stopped and its calendars and events are removed here (cascade.details says how many). Nothing is deleted in the person\'s calendar. A later connect of the same calendar brings the account back and reads it again from nothing.',
    toolClass: 'typical',
    route: calendarsRoute('DELETE', '/api/calendar-accounts/{sid}'),
    operation: 'delete',
    envelope: 'delete_cascade',
    availability: 'ga',
    dangerous: true,
    inputSchema: z.object({ sid: sid('cl_ac_'), ...calendarsCommon }),
    outputSchema: McpCascadeDeleteResponse,
    annotations: { title: 'Delete calendar account', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    ...base,
    name: 'request_calendar_account_connect_link',
    description:
      'Make a hosted link through which a person connects their calendar: result.calendar_connect_link.connect_url is a page where they sign in to Google or Microsoft, or type a CalDAV address with an application password. Send them the URL; when they finish, the account appears in search_calendar_accounts (connected_calendar_account_sid on the link names it) and its first read starts. provider left out lets them pick. The link lives ttl_hours (default 168) and connects one calendar.',
    toolClass: 'typical',
    route: calendarsRoute('POST', '/api/calendar-accounts/request-connect-link'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ ...LinkInput, ...calendarsCommon }),
    outputSchema: McpActionResponse(z.null(), z.object({ calendar_connect_link: CalendarConnectLink })),
    requestExample: { provider: 'google', client_reference: 'crm-user-42' },
    annotations: { title: 'Request calendar account connect link', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    ...base,
    name: 'connect_calendar_account_from_email_account',
    description:
      'Connect the calendar of a mailbox that is already connected (a Google or Microsoft email account, em_ac_...), with no second sign-in: the calendar account rides the mailbox\'s grant. Works when the mailbox was connected with with_calendar: true; otherwise it answers 409 calendar_scope_missing: call reconnect_email_account with with_calendar: true (a working mailbox takes it too), have the owner sign in again, then repeat. A mailbox with no sign-in of its owner behind it (IMAP, a service account, an app-only application) answers 409 email_account_provider_unsupported: its calendar connects through request_calendar_account_connect_link. 409 email_server_not_ready: the mailbox\'s email server is not updated for this yet; use a connect link meanwhile. A caller limited to selected accounts gets 403 account_not_allowed for a mailbox outside them.',
    toolClass: 'typical',
    route: calendarsRoute('POST', '/api/calendar-accounts/connect-email-account'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      email_account_sid: sid('em_ac_').describe('The mailbox, from search_email_accounts.'),
      email_box_sid: sid('em_bx_').nullable().optional().describe('The email server that holds the mailbox, when the workspace has several. Left out: the primary one.'),
      client_reference: z.string().max(128).nullable().optional(),
      ...calendarsCommon,
    }),
    outputSchema: McpActionResponse(CalendarAccount, z.object({
      already_exists: z.boolean().describe('true: this calendar was connected before, and the same account is answered.'),
    })),
    annotations: { title: 'Connect calendar account from email account', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    ...base,
    name: 'reconnect_calendar_account',
    description:
      'Make a link through which the person signs in to a calendar account again, for one that is reconnect_required or disconnected: result.calendar_connect_link.connect_url. The link lands only on this account: a sign-in to another calendar is refused. An account that rides a mailbox has no sign-in of its own (409 credentials_owned_by_email_account): reconnect the mailbox, then connect_calendar_account_from_email_account.',
    toolClass: 'typical',
    route: calendarsRoute('POST', '/api/calendar-accounts/{sid}/reconnect'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: sid('cl_ac_'),
      success_redirect_url: LinkInput.success_redirect_url,
      ttl_hours: ConnectLinkTtlHours,
      ...calendarsCommon,
    }),
    outputSchema: McpActionResponse(CalendarAccount, z.object({ calendar_connect_link: CalendarConnectLink })),
    annotations: { title: 'Reconnect calendar account', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    ...base,
    name: 'disconnect_calendar_account',
    description:
      'Stop a calendar account without losing what was read: its sign-in is forgotten and its push channels are stopped, it is no longer read and takes no writes, and its calendars and events stay as they were. reconnect_calendar_account brings it back.',
    toolClass: 'typical',
    route: calendarsRoute('POST', '/api/calendar-accounts/{sid}/disconnect'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ sid: sid('cl_ac_'), ...calendarsCommon }),
    outputSchema: McpActionResponse(CalendarAccount, z.object({
      already_disconnected: z.boolean().describe('true: the account was disconnected before this call, and nothing changed.'),
      activity_log: CalendarAccountActivityLog.nullable(),
    }).passthrough()),
    annotations: { title: 'Disconnect calendar account', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    ...base,
    name: 'sync_calendar_account',
    description:
      'Read a calendar account now instead of at its next turn: its calendar list and the events of every calendar. Answers at once; the read runs in the background, and the account\'s last_events_sync_at moves when it ends (a webhook calendar-accounts.sync-completed says what changed). The account has to be active.',
    toolClass: 'typical',
    route: calendarsRoute('POST', '/api/calendar-accounts/{sid}/sync-calendar-account'),
    operation: 'action',
    envelope: 'action_async',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ sid: sid('cl_ac_'), ...calendarsCommon }),
    outputSchema: McpAsyncActionResponse(CalendarAccount, z.object({ enqueued_at: z.string() }).passthrough()).extend({
      // The service names the read that tells whether the sync has ended; the email service's sync says it the same way.
      pending: z.array(PendingRef.extend({ polling_hint: z.string() })),
    }),
    annotations: { title: 'Sync calendar account', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    ...scheduling,
    name: 'get_calendar_free_busy',
    description:
      'When the people behind one to ten calendar accounts are busy in a period (35 days at most): per account, the merged busy intervals of its calendars that count as its own time, from the events already read (synced_through says how fresh). Events marked free, declined invitations and cancelled events do not count. An account that is not active answers its status and no intervals.',
    toolClass: 'typical',
    route: calendarsRoute('POST', '/api/calendar-accounts/free-busy'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ ...Period, ...calendarsCommon }),
    outputSchema: McpActionResponse(z.null(), z.object({
      accounts: z.array(z.object({
        calendar_account_sid: z.string(),
        status: CalendarAccountStatus,
        busy: z.array(BusySlot),
        synced_through: z.string().nullable(),
      }).passthrough()),
    })),
    requestExample: { calendar_account_sids: ['cl_ac_Ab3dE6gH9jK2'], from: '2027-03-01T00:00:00Z', to: '2027-03-08T00:00:00Z' },
    annotations: { title: 'Get calendar free-busy', ...RO },
  },
  {
    ...scheduling,
    name: 'find_calendar_availability',
    description:
      'Find the times everybody behind one to ten calendar accounts is free for a meeting of duration_minutes, inside a period (35 days at most): result.slots, earliest first. working_hours keeps the slots inside given hours and weekdays of a time zone; slot_increment_minutes sets how far apart the offered starts are (default 30); buffer_minutes keeps a gap around existing events. result.exhausted false means more slots exist past max_slots. Every account has to be active.',
    toolClass: 'typical',
    route: calendarsRoute('POST', '/api/calendar-accounts/availability'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...Period,
      duration_minutes: z.number().int().min(5).max(480),
      working_hours: z.object({
        time_zone: z.string().describe('IANA time zone, e.g. Europe/Berlin.'),
        days: z.array(z.number().int().min(1).max(7)).min(1).max(7).describe('ISO weekdays, 1 Monday to 7 Sunday.'),
        start: z.string().describe('HH:MM.'),
        end: z.string().describe('HH:MM, after start.'),
      }).nullable().optional(),
      slot_increment_minutes: z.number().int().min(5).max(120).nullable().optional(),
      buffer_minutes: z.number().int().min(0).max(120).nullable().optional(),
      max_slots: z.number().int().min(1).max(100).nullable().optional(),
      ...calendarsCommon,
    }),
    outputSchema: McpActionResponse(z.null(), z.object({
      slots: z.array(BusySlot),
      exhausted: z.boolean(),
      synced_through: z.string().nullable(),
    }).passthrough()),
    requestExample: {
      calendar_account_sids: ['cl_ac_Ab3dE6gH9jK2'], from: '2027-03-01T00:00:00Z', to: '2027-03-05T00:00:00Z', duration_minutes: 30,
      working_hours: { time_zone: 'Europe/Berlin', days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' },
    },
    annotations: { title: 'Find calendar availability', ...RO },
  },
];
