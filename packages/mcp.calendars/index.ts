import type { ToolPackage } from '@gtm/mcp-runtime/types';
import { calendarAccountsTools } from './calendar_accounts/mcp-tools';
import { calendarsTools } from './calendars/mcp-tools';
import { calendarEventsTools } from './calendar_events/mcp-tools';
import { calendarConnectLinksTools } from './calendar_connect_links/mcp-tools';
import { calendarAccountActivityLogTools } from './calendar_account_activity_log/mcp-tools';

const pkg = (entity: string, tools: ToolPackage['tools']): ToolPackage => ({
  id: `mcp.calendars/${entity}`,
  service: 'calendars',
  entity,
  tools,
});

// One ToolPackage per entity of gtm.service.calendars, in the order of its two
// mounts (accounts, events); mounts (apps/worker/src/mounts.config.ts) select
// by package and, for the scheduling pair of calendar_accounts, by tool. See
// PACKAGES.md.
export const calendarsPackages: ToolPackage[] = [
  pkg('calendar_accounts', calendarAccountsTools),
  pkg('calendars', calendarsTools),
  pkg('calendar_connect_links', calendarConnectLinksTools),
  pkg('calendar_account_activity_log', calendarAccountActivityLogTools),
  pkg('calendar_events', calendarEventsTools),
];
