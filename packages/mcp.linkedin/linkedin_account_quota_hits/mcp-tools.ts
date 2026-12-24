// Entity: LinkedIn Account Quota Hit (gtm.service.linkedin)
// Source of truth: product/research/gtm.service.linkedin/entities/linkedin_account_quota_hits.md
// Format: registry v2, where each tool carries route metadata so the generic
// dispatcher can drive it. 1 tool (the linkedin-account-quota-hits route group).
// Immutable append-only audit of LinkedIn-side blocks; read-only public surface.
// Mounted on linkedin.account-monitor.

import { z } from 'zod';
import type { ToolDefinition } from '@gtm/mcp-runtime/types';
import {
  filterOp,
  McpSearchRequestSchema,
  McpSearchResponse,
} from '@gtm/mcp-shared';

// Item projection: every field of LinkedinAccountQuotaHitDomain (append-only: no
// deleted_at / created_by). One write after the insert exists: a hit that was for
// an invitation's note alone loses its limit_type, and updated_at says when
// (gtm.service.linkedin 2b93e996, the discount-note-refusals command). .passthrough() keeps
// forward-compat if the backend adds fields. Counts is the generic
// { total_count, groups:{} } → left loose.
const LinkedinAccountQuotaHit = z.object({
  sid: z.string(),
  team_sid: z.string(),
  linkedin_account_sid: z.string(),

  reason: z.enum(['connection_request', 'inmail', 'other'])
    .describe("What LinkedIn refused, and with it how long the bucket is locked (linkedin_quota_hit_till is the exact moment). connection_request: LinkedIn's limit on invitations locks the account's invitations until its next day and for at least 12 hours; any other 429 on an invitation, or on a page of the invitation lists a sync reads, locks them for an hour. inmail: a refused InMail or message, 3 hours. other (since 2026-08-14): a LinkedIn 429 on any other action bucket (comment, react, follow, posting and the rest), 24 hours; which bucket it was is in limit_type. An invitation refused for its note alone writes no row and locks nothing."),
  limit_type: z.string().nullable()
    .describe("The smart-limit bucket this refusal locked (comment_posts, react_posts, send_connection_requests, …). The disambiguator under reason 'other'. Null only on a hit taken out of the count because it was for an invitation's note alone: such a hit counts for no limit, not in the warmup score, not for the learned ceiling and not in the market benchmark."),

  // Activity counters frozen at quota-hit moment
  daily_count: z.number()
    .describe('Successful actions of that bucket since 00:00 UTC, as they stood when LinkedIn refused. Replies that spent no limit (reply_to_inbound on the message sends) are in none of the three counts, so on an account that answers a lot they read lower than what it sent.'),
  seven_days_count: z.number().describe('The same over the 7 days before the refusal.'),
  thirty_days_count: z.number().describe('The same over the 30 days before the refusal.'),

  // Lock expiry: mirrored into linkedin-account-smart-limits in the same tx
  linkedin_quota_hit_till: z.string().describe("When the lock this refusal set runs out (ISO 8601, UTC). Not the lock that stands now: a repeat refusal within 12 hours moves the lock and writes no row, and a captcha locks without a row at all. The standing lock is linkedin_quota_hit_till on search_linkedin_account_smart_limits. LinkedIn's limit can stand longer than the lock: then the next try is refused again and locks again."),

  // Snapshot pointer: latest warmup snapshot at quota-hit time
  linkedin_account_snapshot_sid: z.string().nullable(),

  // Account flags frozen at quota-hit moment
  has_premium: z.boolean(),
  has_sn: z.boolean(),
  has_recruiter: z.boolean(),

  // Timestamps: append-only
  created_at: z.string(),
  updated_at: z.string()
    .describe('ISO 8601 UTC: written with the row, so it equals created_at, and moved only when a hit that was for an invitation\'s note alone is taken out of the count (limit_type becomes null).'),
}).passthrough();

const LinkedinAccountQuotaHitCounts = z.object({}).passthrough();

const num = (ops: Parameters<typeof filterOp>[1]) => filterOp(z.number().int(), ops).optional();
const dt = (ops: Parameters<typeof filterOp>[1]) => filterOp(z.string(), ops).optional();

const LinkedinAccountQuotaHitFilter = z.object({
  sid: filterOp(z.string(), ['eq', 'in']).optional(),
  linkedin_account_sid: filterOp(z.string(), ['eq', 'in']).optional(),
  linkedin_account_snapshot_sid: filterOp(z.string(), ['eq', 'in', 'is_null']).optional(),
  reason: filterOp(z.string(), ['eq', 'ne', 'in', 'nin']).optional(),
  limit_type: filterOp(z.string(), ['eq', 'ne', 'in', 'nin', 'is_null']).optional()
    .describe('The smart-limit bucket the refusal locked (send_messages, send_connection_requests, ...). One reason can lock more than one bucket. is_null false: only the hits that count for a limit.'),
  has_premium: filterOp(z.boolean(), ['eq']).optional(),
  has_sn: filterOp(z.boolean(), ['eq']).optional(),
  has_recruiter: filterOp(z.boolean(), ['eq']).optional(),
  daily_count: num(['eq', 'gte', 'lte', 'gt', 'lt']),
  seven_days_count: num(['eq', 'gte', 'lte', 'gt', 'lt']),
  thirty_days_count: num(['eq', 'gte', 'lte', 'gt', 'lt']),
  linkedin_quota_hit_till: dt(['gte', 'lte', 'gt', 'lt'])
    .describe('The lock each hit set. Whether a bucket is locked now is asked of search_linkedin_account_smart_limits, by its own linkedin_quota_hit_till.'),
  created_at: dt(['gte', 'lte', 'gt', 'lt']),
}).partial();

const LinkedinAccountQuotaHitInclude = z.enum(['linkedin_account', 'linkedin_account_snapshot']);
const LinkedinAccountQuotaHitSortable = z.enum(['created_at', 'linkedin_quota_hit_till']);

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const base = {
  service: 'linkedin',
  entity: 'linkedin_account_quota_hits',
  mount: 'linkedin.account-monitor',
} as const;

export const linkedinAccountQuotaHitsTools: ToolDefinition[] = [
  {
    ...base,
    name: 'search_linkedin_account_quota_hits',
    description:
      'List LinkedIn-side block events (weekly connection-request cap, InMail rate-limit, a 429 on any action bucket, …) for the team: append-only, one row per (account, reason, bucket) per 12h dedup window. ' +
      'Use for: block-frequency trend, and "at what action volumes do blocks happen" (read the daily_count distribution, with limit_type is_null false). include[] linkedin_account / linkedin_account_snapshot correlate the block with account state at hit time. ' +
      'NOT for "is this account locked now": a repeat refusal inside the window moves the lock and writes no row, so ask search_linkedin_account_smart_limits with linkedin_quota_hit_till: { gt: "<now>" }. NOT for per-target blocks (linkedin-account-block-log). No q. Sort: created_at (default desc) | linkedin_quota_hit_till.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-account-quota-hits/search' },
    operation: 'search',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    inputSchema: McpSearchRequestSchema(LinkedinAccountQuotaHitFilter, LinkedinAccountQuotaHitInclude, LinkedinAccountQuotaHitSortable, 200),
    outputSchema: McpSearchResponse(LinkedinAccountQuotaHit, undefined, LinkedinAccountQuotaHitCounts),
    annotations: { title: 'Search LinkedIn account quota hits', ...RO },
  },
];
