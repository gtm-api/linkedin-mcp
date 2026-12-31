// The Domain projections of gtm.service.calendars, in one module because they
// embed each other (a write answers with the activity-log row it made, a link
// names the account it landed, an event is included with its calendar and its
// account). Each entity's filters, requests and tools stay in its own
// {entity}/mcp-tools.ts.
//
// Source of truth: product/research/gtm.service.calendars/entities/*.md, section
// Domain, checked against fixtures/contract-oracle/calendars.contract.json: every
// key here is a field of the PHP {Entity}Domain (tests/contract-parity.test.ts)
// and every enum is the PHP enum's value set (tests/enum-parity.test.ts).
// .passthrough() on a row keeps a field the backend adds later readable.

import { z } from 'zod';
import { AccessIdentityValue } from '@gtm/mcp-shared';

// ─── enums ─────────────────────────────────────────────────────────

export const CalendarAccountProvider = z.enum(['google', 'microsoft', 'caldav']);
export const CalendarAccountStatus = z.enum(['connecting', 'active', 'reconnect_required', 'disconnected']);
export const CalendarAccountStatusReason = z.enum([
  'auth_revoked', 'calendar_scope_missing', 'email_account_gone', 'email_account_reconnect_required',
  'email_box_unreachable_for_long', 'provider_policy',
]);
export const CalendarAccountCredentialsSource = z.enum(['own', 'email_account']);
export const CalendarAccountSyncConfigKey = z.enum(['calendars', 'events']);
export const CalendarAccountWebhookConfigKey = z.enum(['calendar-accounts', 'calendars', 'calendar-events']);

export const CalendarAccessRole = z.enum(['owner', 'writer', 'reader', 'free_busy_reader']);

export const CalendarEventKind = z.enum(['single', 'master', 'occurrence', 'exception']);
export const CalendarEventStatus = z.enum(['confirmed', 'tentative', 'cancelled']);
export const CalendarEventVisibility = z.enum(['default', 'public', 'private']);
export const CalendarEventTransparency = z.enum(['opaque', 'transparent']);
export const CalendarEventResponseStatus = z.enum(['needs_action', 'accepted', 'declined', 'tentative']);
export const CalendarEventAttendeeType = z.enum(['required', 'optional', 'resource']);
export const CalendarEventConferenceProvider = z.enum(['google_meet', 'teams', 'zoom', 'custom']);
export const CalendarEventEditScope = z.enum(['this', 'this_and_following', 'all']);

export const CalendarConnectLinkStatus = z.enum(['active', 'expired', 'used', 'revoked']);

export const CalendarAccountActivityLogActionType = z.enum([
  'connect', 'reconnect', 'disconnect', 'delete', 'calendars_sync', 'events_sync', 'calendar_create', 'calendar_update',
  'calendar_delete', 'event_create', 'event_update', 'event_delete', 'event_respond', 'push_channel_register', 'push_channel_renew',
]);
export const CalendarAccountActivityLogOutcome = z.enum(['success', 'failed']);
export const CalendarAccountActivityLogTrigger = z.enum(['api', 'bootstrap', 'scheduled', 'push', 'system']);

// ─── values ────────────────────────────────────────────────────────

const ts = () => z.string().nullable();

/** What the account's provider can do; a tool that needs one of these says which. */
export const CalendarAccountCapabilities = z.object({
  push: z.boolean().describe('Changes made in the calendar arrive in seconds; false: at the sync interval.'),
  rsvp: z.boolean().describe('respond_to_calendar_event works on this account.'),
  conference_autocreate: z.boolean().describe('The provider makes its own call (Google Meet, Teams) when an event asks for one with no url.'),
  notify_suppression: z.boolean().describe('notify: false is honoured: attendees are not mailed.'),
  instance_edit: z.boolean().describe('One occurrence of a series can be changed or removed alone (scope this).'),
  this_and_following: z.boolean().describe('A series can be changed from one occurrence on (scope this_and_following).'),
  calendar_crud: z.boolean().describe('Calendars can be created, renamed and deleted.'),
  invitations: z.boolean().describe('Attendees are mailed an invitation by the provider.'),
}).passthrough();

const SyncConfigEntry = z.object({ interval_minutes: z.number().int() }).passthrough();
const WebhookConfigEntry = z.object({ enabled: z.boolean() }).passthrough();

/** Per-account sync cadence: `calendars` (the list) and `events`, in minutes. A key left out keeps the default (360 and 15). */
export const CalendarAccountSyncConfig = z.object({ entries: z.record(SyncConfigEntry) }).passthrough();
/** Per-account switches of the three webhook families. A key left out is on. */
export const CalendarAccountWebhookConfig = z.object({ entries: z.record(WebhookConfigEntry) }).passthrough();

export const CalendarEventOrganizer = z.object({
  email: z.string(),
  display_name: z.string().nullable(),
}).passthrough();

export const CalendarEventAttendee = z.object({
  email: z.string(),
  display_name: z.string().nullable(),
  type: CalendarEventAttendeeType,
  response_status: CalendarEventResponseStatus,
  comment: z.string().nullable(),
  is_organizer: z.boolean(),
}).passthrough();

export const CalendarEventConference = z.object({
  provider: CalendarEventConferenceProvider,
  url: z.string().nullable(),
  conference_id: z.string().nullable(),
}).passthrough();

// ─── rows ──────────────────────────────────────────────────────────

export const CalendarAccount = z.object({
  sid: z.string(),
  team_sid: z.string(),
  provider: CalendarAccountProvider,
  email: z.string().describe("The calendar's own address at its provider."),
  display_name: z.string().nullable(),
  client_reference: z.string().nullable(),
  status: CalendarAccountStatus,
  status_reason: z.string().nullable().describe('Why the account is reconnect_required, a CalendarAccountStatusReason; null otherwise.'),
  credentials_source: CalendarAccountCredentialsSource.describe('own: the account holds its own sign-in. email_account: it rides the grant of a mailbox (email_account_sid).'),
  email_account_sid: z.string().nullable(),
  email_box_sid: z.string().nullable(),
  caldav_url: z.string().nullable(),
  capabilities: CalendarAccountCapabilities,
  default_conference_provider: CalendarEventConferenceProvider.nullable(),
  sync_config: CalendarAccountSyncConfig.nullable(),
  webhook_config: CalendarAccountWebhookConfig.nullable(),
  last_calendars_sync_at: ts(),
  last_events_sync_at: ts(),
  connected_at: ts(),
  reconnect_required_at: ts(),
  disconnected_at: ts(),
  created_by: AccessIdentityValue.nullable(),
  created_at: ts(),
  updated_at: ts(),
  deleted_at: ts(),
}).passthrough();

export const Calendar = z.object({
  sid: z.string(),
  team_sid: z.string(),
  calendar_account_sid: z.string(),
  provider_calendar_id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  time_zone: z.string().nullable(),
  color: z.string().nullable(),
  is_primary: z.boolean(),
  is_read_only: z.boolean().describe('true: the account cannot write events here.'),
  access_role: CalendarAccessRole,
  is_busy_relevant: z.boolean().describe("true: its events count as the person's own busy time in free-busy and availability."),
  last_events_sync_at: ts(),
  created_by: AccessIdentityValue.nullable(),
  created_at: ts(),
  updated_at: ts(),
  deleted_at: ts(),
}).passthrough();

export const CalendarEvent = z.object({
  sid: z.string(),
  team_sid: z.string(),
  calendar_account_sid: z.string(),
  calendar_sid: z.string(),
  provider_event_id: z.string(),
  ical_uid: z.string().nullable().describe('The same for every copy of one meeting, in every attendee\'s calendar: the key to dedup a meeting by.'),
  title: z.string().nullable(),
  body: z.string().nullable(),
  location: z.string().nullable(),
  starts_at: z.string().describe('ISO 8601 UTC. An all-day event: midnight UTC of its first day.'),
  ends_at: z.string().describe('ISO 8601 UTC, exclusive.'),
  is_all_day: z.boolean(),
  time_zone: z.string().nullable(),
  organizer: CalendarEventOrganizer.nullable(),
  attendees: z.array(CalendarEventAttendee),
  attendees_count: z.number().int(),
  is_organized_by_account: z.boolean(),
  my_response_status: CalendarEventResponseStatus.nullable().describe("The account's own answer to the invitation; null where it is not an attendee."),
  status: CalendarEventStatus,
  visibility: CalendarEventVisibility,
  transparency: CalendarEventTransparency.describe('opaque: the time is busy. transparent: it is free.'),
  conference: CalendarEventConference.nullable(),
  html_link: z.string().nullable(),
  recurrence: z.array(z.string()).nullable().describe('RFC 5545 lines (RRULE, RDATE, EXDATE); on a master only.'),
  kind: CalendarEventKind.describe('single; master (the series itself, not listed by default); occurrence (one date of a series); exception (an occurrence somebody changed).'),
  master_event_sid: z.string().nullable(),
  original_starts_at: ts().describe('The slot of the series an occurrence or an exception stands in.'),
  provider_created_at: ts(),
  provider_updated_at: ts(),
  created_by: AccessIdentityValue.nullable(),
  created_at: ts(),
  updated_at: ts(),
  deleted_at: ts(),
}).passthrough();

export const CalendarConnectLink = z.object({
  sid: z.string(),
  team_sid: z.string(),
  provider: CalendarAccountProvider.nullable().describe('null: the page lets the person pick.'),
  calendar_account_sid: z.string().nullable().describe('Set on a reconnect link: it lands only on that account.'),
  success_redirect_url: z.string().nullable(),
  display_name: z.string().nullable(),
  client_reference: z.string().nullable(),
  connect_url: z.string().describe('The page the person signs in on. Whoever holds it can connect a calendar to this workspace until it expires.'),
  status: CalendarConnectLinkStatus,
  expires_at: z.string(),
  last_opened_at: ts(),
  used_at: ts(),
  connected_calendar_account_sid: z.string().nullable().describe('The account its completed connect landed.'),
  revoked_at: ts(),
  created_by: AccessIdentityValue.nullable(),
  created_at: ts(),
  updated_at: ts(),
}).passthrough();

export const CalendarAccountActivityLog = z.object({
  sid: z.string(),
  team_sid: z.string(),
  calendar_account_sid: z.string(),
  calendar_sid: z.string().nullable(),
  calendar_event_sid: z.string().nullable(),
  action_type: CalendarAccountActivityLogActionType,
  outcome: CalendarAccountActivityLogOutcome,
  trigger: CalendarAccountActivityLogTrigger,
  error_code: z.string().nullable(),
  error_message: z.string().nullable(),
  provider_code: z.string().nullable().describe("The provider's own error code, as it gave it."),
  counts: z.record(z.number()).nullable().describe('What a sync pass changed, e.g. events_created, events_updated, events_deleted.'),
  duration_ms: z.number().int().nullable(),
  trace_id: z.string().nullable(),
  created_by: AccessIdentityValue.nullable(),
  created_at: ts(),
}).passthrough();

/** `result.activity_log` of a write: the row the write left in the account's log. */
export const WriteResult = z.object({ activity_log: CalendarAccountActivityLog.nullable() }).passthrough();
