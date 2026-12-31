// Entity: Calendar Account Activity Log (gtm.service.calendars), what happened
// to a calendar account: its connects, its sync passes and every write
// Source of truth: product/research/gtm.service.calendars/entities/calendar_account_activity_log.md
// Format: registry v2. 1 definition, served on calendars.accounts.

import { z } from 'zod';
import type { ToolDefinition } from '@gtm/mcp-runtime/types';
import { McpSearchResponse } from '@gtm/mcp-shared';
import {
  CalendarAccountActivityLog, CalendarAccountActivityLogActionType, CalendarAccountActivityLogOutcome, CalendarAccountActivityLogTrigger,
} from '../domains';
import { calendarsRoute, oneOf, RO, searchInput, str, when } from '../shared';

const CalendarAccountActivityLogFilter = z.object({
  sid: str(['eq', 'in']),
  calendar_account_sid: str(['eq', 'in']),
  calendar_sid: str(['eq', 'in', 'is_null']),
  calendar_event_sid: str(['eq', 'in', 'is_null']),
  action_type: oneOf(CalendarAccountActivityLogActionType),
  outcome: oneOf(CalendarAccountActivityLogOutcome, ['eq']).describe('{ eq: failed }: what went wrong, each with its error_code and the provider\'s own code.'),
  trigger: oneOf(CalendarAccountActivityLogTrigger),
  created_at: when(),
}).partial();

const base = { service: 'calendars', entity: 'calendar_account_activity_log', mount: 'calendars.accounts' } as const;

export const calendarAccountActivityLogTools: ToolDefinition[] = [
  {
    ...base,
    name: 'search_calendar_account_activity_log',
    description:
      'Read what happened to a calendar account, newest first: connects and reconnects, each sync pass that changed something (with what it changed, in counts, and what started it: the schedule, a push from the provider, a request), every event and calendar write, and every failure with its error_code and the provider\'s own code. The place to look when an account stopped syncing or a write was refused.',
    toolClass: 'typical',
    route: calendarsRoute('POST', '/api/calendar-account-activity-log/search'),
    operation: 'search',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    inputSchema: searchInput(CalendarAccountActivityLogFilter, z.enum(['created_at'])),
    outputSchema: McpSearchResponse(CalendarAccountActivityLog),
    annotations: { title: 'Search calendar account activity log', ...RO },
  },
];
