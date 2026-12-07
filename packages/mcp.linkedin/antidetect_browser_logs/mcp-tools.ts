// Entity: Antidetect Browser Log (gtm.service.linkedin)
// Source of truth: product/research/gtm.service.linkedin/entities/antidetect_browser_logs.md
// Format: registry v2, where each tool carries route metadata so the generic
// dispatcher can drive it. 1 tool (the antidetect-browser-logs route group, a
// read-only runtime-log surface), mounted on linkedin.browsers.

import { z } from 'zod';
import type { ToolDefinition } from '@gtm/mcp-runtime/types';
import {
  filterOp,
  McpSearchRequestSchema,
  McpSearchResponse,
} from '@gtm/mcp-shared';

// Tight item projection: every AntidetectBrowserLogDomain field (research §Domain),
// correct type + nullability. Append-only log: no deleted_at column, and the
// updated_at Laravel writes with the row never moves.
// `body` is genuinely free-form (shape varies by event_type), so it is typed as the
// documented object|string union, nullable. passthrough tolerates future additions.
const AntidetectBrowserLog = z.object({
  sid: z.string(),
  team_sid: z.string(),
  antidetect_browser_sid: z.string(),
  automation_server_sid: z.string().nullable(),
  level: z.enum(['info', 'error']),
  event_type: z.enum([
    // Lifecycle (8)
    'started_on_schedule', 'stopped_on_schedule', 'started_by_user', 'stopped_by_user',
    'started_after_maintenance', 'stopped_before_delete',
    'stopped_for_maintenance', 'released_after_maintenance',
    // Error (11). `account_restricted` is the post-logout probe's verdict row: no
    // public profile for the member's stable id, the parent moved login_issue ->
    // restricted; its body carries the identities asked and the node's answer.
    // The re-check ladder (gtm.service.linkedin c7702d7, 2026-10-23) reads a
    // restricted member again from another account of the fleet:
    // `account_restriction_rechecked` is one such read, `account_restriction_lifted`
    // the read that found the profile served again (the browser moves to login_issue).
    // `account_mismatch` (2026-12-07) is the start probe's verdict row when the
    // browser is signed in as another LinkedIn member than the account: the parent
    // moved to account_mismatch, and the body names both members, `expected` (the
    // account, with its linkedin_account_sid) and `found` (who is signed in), each
    // with ln_id, ln_member_id, nickname and full_name.
    'start_failure', 'proxy_error', 'login_issue', 'runtime_error',
    'started_after_error', 'server_unreachable', 'error_escalation', 'account_restricted',
    'account_restriction_rechecked', 'account_restriction_lifted', 'account_mismatch',
    // Ops (1)
    'proxy_replaced',
  ]),
  code: z.number().nullable(),
  body: z.union([z.record(z.unknown()), z.string()]).nullable(),
  created_at: z.string(),
  updated_at: z.string()
    .describe('ISO 8601 UTC: written with the row and never moved (the log is append-only), so it equals created_at.'),
}).passthrough();

// Counts block: concrete shape from research (search per-tool block).
const AntidetectBrowserLogCounts = z.object({
  total_count: z.number(),
  groups: z.record(z.unknown()), // dynamic breakdown, object even when empty
}).passthrough();

const AntidetectBrowserLogFilter = z.object({
  sid: filterOp(z.string(), ['eq', 'in']).optional(),
  antidetect_browser_sid: filterOp(z.string(), ['eq', 'in']).optional(),
  automation_server_sid: filterOp(z.string(), ['eq', 'in', 'is_null']).optional(),
  level: filterOp(z.string(), ['eq', 'ne', 'in', 'nin']).optional(),
  event_type: filterOp(z.string(), ['eq', 'ne', 'in', 'nin']).optional(),
  code: filterOp(z.number().int(), ['eq', 'ne', 'in', 'nin', 'is_null']).optional(),
  created_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt']).optional(),
}).partial();

const AntidetectBrowserLogInclude = z.enum(['antidetect_browser']);

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const base = {
  service: 'linkedin',
  entity: 'antidetect_browser_logs',
  mount: 'linkedin.browsers',
} as const;

export const antidetectBrowserLogsTools: ToolDefinition[] = [
  {
    ...base,
    name: 'search_antidetect_browser_logs',
    description:
      "List antidetect-browser runtime log rows for the team with filters, sorting and cursor pagination. This is the operational trail behind a browser's status (start/stop, runtime errors, proxy issues, logouts). Returns a counts block of predicate tallies; include[] can eager-load the antidetect_browser. Scope to one browser with antidetect_browser_sid.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/antidetect-browser-logs/search' },
    operation: 'search',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    inputSchema: McpSearchRequestSchema(AntidetectBrowserLogFilter, AntidetectBrowserLogInclude, undefined, 200),
    outputSchema: McpSearchResponse(AntidetectBrowserLog, undefined, AntidetectBrowserLogCounts),
    annotations: { title: 'Search antidetect browser logs', ...RO },
  },
];
