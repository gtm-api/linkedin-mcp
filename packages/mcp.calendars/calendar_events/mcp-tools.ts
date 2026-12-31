// Entity: Calendar Event (gtm.service.calendars), an event of a connected calendar
// Source of truth: product/research/gtm.service.calendars/entities/calendar_events.md
// Format: registry v2. 7 definitions (the calendar-events route group), all
// served on calendars.events.
//
// A series is a master row with its rule and one row per date inside the window
// (30 days back, 395 ahead): an occurrence, or an exception where somebody
// changed that date. A search lists the dates and leaves the masters out unless
// asked, so a week of a weekly meeting reads as its meetings.

import { z } from 'zod';
import type { ToolDefinition } from '@gtm/mcp-runtime/types';
import { McpActionResponse, McpCreateResponse, McpGetResponse, McpMetricsResponse, McpSearchResponse, McpSimpleDeleteResponse, McpUpdateResponse } from '@gtm/mcp-shared';
import {
  Calendar, CalendarAccount, CalendarEvent, CalendarEventAttendeeType, CalendarEventConferenceProvider, CalendarEventEditScope,
  CalendarEventKind, CalendarEventResponseStatus, CalendarEventStatus, CalendarEventTransparency, CalendarEventVisibility, WriteResult,
} from '../domains';
import { calendarsCommon, calendarsRoute, flag, oneOf, RO, searchInput, sid, str, when, WRITE_OPEN } from '../shared';
import { filterOp } from '@gtm/mcp-shared';

const CalendarEventFilter = z.object({
  sid: str(['eq', 'in']),
  calendar_account_sid: str(['eq', 'in']),
  calendar_sid: str(['eq', 'in']),
  provider_event_id: str(['eq', 'in']),
  ical_uid: str(['eq', 'in', 'is_null']).describe('The id one meeting has in every attendee\'s calendar: the key to dedup a meeting by.'),
  q: z.string().max(255).optional().describe('A part of the title or the location.'),
  attendee_email: str(['eq', 'in']).describe('{ eq: anna@acme.com }: the events that person is invited to.'),
  organizer_email: str(['eq', 'in']),
  is_organized_by_account: flag(),
  my_response_status: oneOf(CalendarEventResponseStatus, ['eq', 'ne', 'in', 'nin', 'is_null']).describe('{ eq: needs_action }: the invitations the account has not answered.'),
  status: oneOf(CalendarEventStatus),
  transparency: oneOf(CalendarEventTransparency, ['eq']),
  kind: oneOf(CalendarEventKind).describe('Left out: every kind but master. { eq: master }: the series themselves, each with its rule.'),
  is_all_day: flag(),
  master_event_sid: str(['eq', 'in', 'is_null']).describe('{ eq: cl_ev_... }: the dates of one series.'),
  starts_at: when().describe('{ gte: 2027-03-01T00:00:00Z, lt: 2027-03-08T00:00:00Z }: the events that start in that week.'),
  ends_at: when(),
  attendees_count: filterOp(z.number().int(), ['eq', 'gte', 'lte', 'gt', 'lt']).optional(),
  provider_updated_at: when(),
  created_at: when(),
  updated_at: when(),
  deleted_at: when(['is_null', 'gte', 'lte']).describe('{ is_null: false }: the deleted and cancelled events too.'),
}).partial();

const CalendarEventIncluded = z.object({
  calendar: Calendar.optional(),
  calendar_account: CalendarAccount.optional(),
  master_event: CalendarEvent.optional(),
}).passthrough();

const Attendees = z.array(z.object({
  email: z.string().email().max(320),
  display_name: z.string().max(255).nullable().optional(),
  type: CalendarEventAttendeeType.nullable().optional().describe('required (default), optional, or resource (a room).'),
})).max(100).describe('Up to 100. On an update the list replaces the one the event has.');

const Conference = z.object({
  provider: CalendarEventConferenceProvider,
  url: z.string().url().max(2048).nullable().optional().describe('The link of a call you made yourself (a Zoom room, any https address). Left out with google_meet on a Google account or teams on a Microsoft one: the provider makes the call.'),
}).describe('The call of the event. An event takes one; an event that has a call takes no second.');

const AllDay = z.object({
  start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('YYYY-MM-DD, the first day.'),
  end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('YYYY-MM-DD, the last day, itself included.'),
});

const Content = {
  body: z.string().max(32768).nullable().optional(),
  location: z.string().max(2048).nullable().optional(),
  starts_at: z.string().optional().describe('ISO 8601. With ends_at: a timed event. Leave both out for an all-day event.'),
  ends_at: z.string().optional().describe('ISO 8601, after starts_at.'),
  time_zone: z.string().optional().describe('IANA time zone the event is shown in and a series repeats in, e.g. Europe/Berlin. Left out: the calendar\'s own.'),
  all_day: AllDay.optional().describe('An all-day event, instead of starts_at and ends_at.'),
  attendees: Attendees.optional(),
  conference: Conference.optional(),
  recurrence: z.array(z.string().max(2048)).max(20).optional().describe('RFC 5545 lines that make the event a series, e.g. ["RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10"]. RRULE, RDATE and EXDATE lines; a Microsoft account takes one RRULE and no date lists.'),
  visibility: CalendarEventVisibility.optional(),
  transparency: CalendarEventTransparency.optional().describe('opaque (default): the time is busy. transparent: it stays free.'),
  notify: z.boolean().optional().describe('false: do not mail the attendees about this write. Honoured by Google; Microsoft mails them always.'),
};

const Scope = CalendarEventEditScope.optional()
  .describe('For a date of a series: this (default: that date alone), this_and_following (from that date on; Google only) or all (the whole series). A single event and a master take all.');

const EventMetrics = z.object({
  events_count: z.number().int().describe('Events that start in the period; a series counts by its dates, never by its master.'),
  total_duration_minutes: z.number().int().describe('The length of the timed events, added up; all-day events add nothing.'),
  avg_duration_minutes: z.number().nullable().describe('Per timed event; null when there is none.'),
  external_meetings_count: z.number().int().describe("Events with at least one attendee outside the account's own mail domain."),
  accepted_rate: z.number().nullable().describe('Of the invitations the account received in the period: accepted over all, 0 to 1; null when there were none.'),
}).passthrough();

// The shared metrics envelope with this route's blocks typed: the window as it was
// read, the counts of the filter's whole scope (the ones a search answers), the
// window's numbers, and one entry per key when group_by was passed.
const metricsEnvelope = McpMetricsResponse(EventMetrics);
const EventMetricsResponse = metricsEnvelope.extend({
  metrics: metricsEnvelope.shape.metrics.extend({
    period: z.object({ from: z.string(), to: z.string() }).passthrough(),
    aggregated: z.object({
      counts: z.object({ total_count: z.number().int(), upcoming_count: z.number().int() }).passthrough(),
      metrics: EventMetrics,
    }).passthrough(),
    groups: z.array(z.object({ key: z.string(), metrics: EventMetrics }).passthrough()).optional()
      .describe('Only when group_by was passed: the same numbers per value of that field.'),
  }),
});

const base = { service: 'calendars', entity: 'calendar_events', mount: 'calendars.events' } as const;

export const calendarEventsTools: ToolDefinition[] = [
  {
    ...base,
    name: 'search_calendar_events',
    description:
      'List the events of the connected calendars: each with its time, title, place, attendees and their answers, the account\'s own answer (my_response_status), its call link and, for a date of a series, its master. Filter by time ({ starts_at: { gte, lt } }), calendar, attendee_email, or my_response_status needs_action for the unanswered invitations. A series is listed as its dates, not as its master. Sort by starts_at for an agenda. counts says how many there are by status and kind.',
    toolClass: 'typical',
    route: calendarsRoute('POST', '/api/calendar-events/search'),
    operation: 'search',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    inputSchema: searchInput(CalendarEventFilter, z.enum(['starts_at', 'ends_at', 'provider_updated_at', 'created_at', 'updated_at']), z.enum(['calendar', 'calendar_account'])),
    outputSchema: McpSearchResponse(CalendarEvent, CalendarEventIncluded),
    requestExample: {
      filter: { calendar_account_sid: { eq: 'cl_ac_Ab3dE6gH9jK2' }, starts_at: { gte: '2027-03-01T00:00:00Z', lt: '2027-03-08T00:00:00Z' } },
      sort: { field: 'starts_at', direction: 'asc' },
    },
    annotations: { title: 'Search calendar events', ...RO },
  },
  {
    ...base,
    name: 'get_calendar_event',
    description:
      'Read one event by sid, whole: body, attendees with their answers and comments, the call, and for a master its recurrence lines. include: ["calendar", "calendar_account", "master_event"] adds the rows it belongs to.',
    toolClass: 'trivial',
    route: calendarsRoute('GET', '/api/calendar-events/{sid}'),
    operation: 'get',
    envelope: 'get',
    availability: 'ga',
    dangerous: false,
    inputSchema: z.object({ sid: sid('cl_ev_'), include: z.array(z.enum(['calendar', 'calendar_account', 'master_event'])).optional(), ...calendarsCommon }),
    outputSchema: McpGetResponse(CalendarEvent, CalendarEventIncluded),
    annotations: { title: 'Get calendar event', ...RO },
  },
  {
    ...base,
    name: 'get_calendar_event_metrics',
    description:
      'Count the events that start in a period (366 days at most): how many, their total and average length, how many are meetings with somebody outside the account\'s own mail domain, and the share of received invitations the account accepted. Narrow with the same filter as search_calendar_events; group_by adds metrics.groups, the same numbers per calendar account, calendar, status or who organized. The numbers are in metrics.aggregated.metrics.',
    toolClass: 'typical',
    route: calendarsRoute('POST', '/api/calendar-events/metrics'),
    operation: 'metrics',
    envelope: 'metrics',
    availability: 'ga',
    dangerous: false,
    inputSchema: z.object({
      period: z.object({
        from: z.string().describe('ISO 8601 UTC, inclusive.'),
        to: z.string().describe('ISO 8601 UTC, exclusive; after from.'),
      }),
      filter: CalendarEventFilter.optional(),
      group_by: z.enum(['calendar_account_sid', 'calendar_sid', 'status', 'is_organized_by_account']).nullable().optional(),
      ...calendarsCommon,
    }),
    outputSchema: EventMetricsResponse,
    requestExample: { period: { from: '2027-03-01T00:00:00Z', to: '2027-04-01T00:00:00Z' }, group_by: 'calendar_account_sid' },
    annotations: { title: 'Get calendar event metrics', ...RO },
  },
  {
    ...base,
    name: 'create_calendar_event',
    description:
      'Create an event in a calendar, at its provider: it appears in the person\'s own calendar, and the attendees are invited by the provider. Timed (starts_at and ends_at) or all-day (all_day), never both. conference adds a call: google_meet on a Google account or teams on a Microsoft one is made by the provider and its link is in the answer; any other call is a url you bring. recurrence makes it a series. The calendar must not be read-only and its account must be active. Find free time first with find_calendar_availability.',
    toolClass: 'complex',
    route: calendarsRoute('POST', '/api/calendar-events'),
    operation: 'create',
    envelope: 'create',
    availability: 'ga',
    dangerous: false,
    inputSchema: z.object({
      calendar_sid: sid('cl_cd_').describe('The calendar to write into, from search_calendars ({ is_read_only: { eq: false } }).'),
      title: z.string().min(1).max(1024),
      ...Content,
      ...calendarsCommon,
    }),
    outputSchema: McpCreateResponse(CalendarEvent).extend({ result: WriteResult.optional() }),
    requestExample: {
      calendar_sid: 'cl_cd_Ab3dE6gH9jK2', title: 'Intro call', starts_at: '2027-03-04T15:00:00Z', ends_at: '2027-03-04T15:30:00Z',
      attendees: [{ email: 'anna@acme.com' }], conference: { provider: 'google_meet' },
    },
    annotations: { title: 'Create calendar event', ...WRITE_OPEN },
  },
  {
    ...base,
    name: 'update_calendar_event',
    description:
      'Change an event at its provider: any of its title, body, place, time, attendees, call, visibility. Only the fields you send change; attendees replaces the whole list. For a date of a series, scope says how much changes: this (that date alone, the default), this_and_following or all. An event changed in the calendar since it was last read answers 409 event_changed_at_provider: read it again and repeat. What the account\'s provider cannot do (capabilities) answers 422 with what works instead.',
    toolClass: 'complex',
    route: calendarsRoute('PATCH', '/api/calendar-events/{sid}'),
    operation: 'update',
    envelope: 'update',
    availability: 'ga',
    dangerous: false,
    inputSchema: z.object({
      sid: sid('cl_ev_'),
      title: z.string().min(1).max(1024).optional(),
      scope: Scope,
      ...Content,
      ...calendarsCommon,
    }),
    outputSchema: McpUpdateResponse(CalendarEvent).extend({ result: WriteResult.optional() }),
    requestExample: { sid: 'cl_ev_Ab3dE6gH9jK2', starts_at: '2027-03-04T16:00:00Z', ends_at: '2027-03-04T16:30:00Z' },
    annotations: { title: 'Update calendar event', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    ...base,
    name: 'delete_calendar_event',
    description:
      'Delete an event at its provider: it leaves the person\'s calendar, and where the account organizes it the attendees are told it is cancelled. For a date of a series, scope says how much goes: this (that date alone, the default), this_and_following or all (the whole series, by any of its dates). result.deleted_count says how many rows went.',
    toolClass: 'typical',
    route: calendarsRoute('DELETE', '/api/calendar-events/{sid}'),
    operation: 'delete',
    envelope: 'delete_simple',
    availability: 'ga',
    dangerous: true,
    inputSchema: z.object({
      sid: sid('cl_ev_'),
      scope: Scope,
      notify: Content.notify,
      ...calendarsCommon,
    }),
    outputSchema: McpSimpleDeleteResponse.extend({
      result: WriteResult.extend({ deleted_count: z.number().int() }).optional(),
    }),
    annotations: { title: 'Delete calendar event', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
  {
    ...base,
    name: 'respond_to_calendar_event',
    description:
      'Answer an invitation for the account: accepted, declined or tentative. The organizer and the other attendees see the answer; item.my_response_status carries it. For a date of a series, scope this answers that date and all the whole series. An event the account organizes has nothing to answer (409 account_is_organizer), nor one it is not invited to (409 account_not_invited). A CalDAV server that does not say which attendee the account is cannot be answered through (422, capability rsvp).',
    toolClass: 'typical',
    route: calendarsRoute('POST', '/api/calendar-events/{sid}/respond'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: sid('cl_ev_'),
      response: z.enum(['accepted', 'declined', 'tentative']),
      comment: z.string().max(1024).nullable().optional().describe('A note to the organizer. Carried by Google and Microsoft; a CalDAV server drops it.'),
      scope: z.enum(['this', 'all']).optional(),
      ...calendarsCommon,
    }),
    outputSchema: McpActionResponse(CalendarEvent, WriteResult),
    requestExample: { sid: 'cl_ev_Ab3dE6gH9jK2', response: 'accepted' },
    annotations: { title: 'Respond to calendar event', ...WRITE_OPEN },
  },
];
