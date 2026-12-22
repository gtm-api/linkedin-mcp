// Entity: Webhook (gtm.service.orchestration)
// Source of truth: product/research/gtm.service.orchestration/entities/webhooks.md
// Format: registry v2. Each tool carries route metadata so the generic
// dispatcher can drive it. 7 tools (the webhooks route group), mounted on
// orchestration.webhooks alongside webhook-logs. Routing layer of the
// three-layer webhook architecture (KNOWLEDGE §4.4).
//
// The whole webhook surface moved out of gtm.service.linkedin into
// gtm.service.orchestration (one central emitter for every producer service),
// so these tools are served by the orchestration base URL. The routes
// themselves did not change: verified against
// fixtures/contract-oracle/orchestration.contract.json.

import { z } from 'zod';
import type { ToolDefinition } from '@gtm/mcp-runtime/types';
import {
  filterOp,
  usageMetaField,
  AccessIdentityValue,
  McpActionResponse,
  McpCreateResponse,
  McpUpdateResponse,
  McpSimpleDeleteResponse,
  McpSimpleDeleteRequestSchema,
  McpGetRequestSchema,
  McpGetResponse,
  McpSearchRequestSchema,
  McpSearchResponse,
} from '@gtm/mcp-shared';

const SID = z.string().length(18).startsWith('wh_hk_')
  .describe('Webhook sid (wh_hk_…).');

const WebhookStatus = z.enum(['on', 'off', 'failed']);

// The subscribable event vocabulary, verbatim from the create/update rules()
// (WebhookEventTypeEnum, 117 cases with the email-boxes.* of 2026-11-18 and 2026-11-23, email-accounts.signed-in of 2026-11-23 and the two account-mismatch events of 2026-12-07, and the '*'
// wildcard the rules add). It has to be a closed set on this side:
// an in: rule 422s with "invalid", never with the list, and an agent cannot
// subscribe to an event it has to guess the name of.
//
// The count above was 89 while the array held 90 and PHP held 94, so the header
// disagreed with its own list and with the catalog at the same time. The four
// values that were missing are the two subscription-hold pairs, added below:
// they are emitted and subscribable over REST, so they were unreachable through
// MCP only. Diffed case-for-case against the PHP enum on 2026-08-13.
// Keep this list sorted the way the PHP enum is: additions go next to their
// service block, not at the end.
const WebhookEventType = z.enum([
  'linkedin-accounts.created',
  'linkedin-accounts.restored',
  'linkedin-accounts.deleted',
  'linkedin-accounts.initial-sync-started',
  'linkedin-accounts.initial-sync-done',
  'linkedin-accounts.initial-sync-held',
  'linkedin-accounts.sync-reset',
  'linkedin-accounts.sync-config-updated',
  'linkedin-accounts.smart-limits-changed',
  'linkedin-accounts.premium-changed',
  'linkedin-accounts.login-succeeded',
  'linkedin-accounts.login-failed',
  'linkedin-accounts.logged-out',
  'linkedin-accounts.restricted',
  // The restriction is over (2026-10-23; gtm.service.linkedin 8c9d43c, gtm.lib.common
  // c7702d7): a read on the re-check ladder found the member's public profile again
  // and the browser went back to login_issue. Once per lift; the browser-level twin is
  // antidetect-browsers.restriction-lifted below.
  'linkedin-accounts.restriction-lifted',
  // The bound browser is signed in to LinkedIn as ANOTHER member than the account
  // (2026-12-07): the start probe checked who is signed in against the account's
  // ln_id and the browser went to account_mismatch, where nothing runs on it until
  // a person signs that member out and signs in as the account's own. Once per
  // episode; the next start with the right member ends it with
  // linkedin-accounts.login-succeeded. Payload: sid, team_sid,
  // antidetect_browser_sid, signed_in_as (the member found in the browser: ln_id,
  // ln_member_id, nickname, full_name), observed_at. The browser-level twin is
  // antidetect-browsers.account-mismatch below.
  'linkedin-accounts.account-mismatch',
  'linkedin-accounts.recruiter-signed-out',
  'linkedin-accounts.recruiter-signed-in',
  'linkedin-accounts.heartbeat-stale',
  'linkedin-accounts.heartbeat-restored',
  'linkedin-accounts.subscription-hold-applied',
  'linkedin-accounts.subscription-hold-released',
  // A call an account dispatched ended failed (2026-10-05; gtm.service.linkedin
  // adf6798, gtm.lib.common 1e87662): one event per activity-log row, with
  // failure_source and, on a send verb's row, send_outcome.
  'linkedin-account-activity-log.task-failed',
  'linkedin-account-block-log.recorded',
  'linkedin-account-snapshot.captured',
  'linkedin-account-quota-hits.recorded',
  'linkedin-account-smart-limits.limit-reached',
  'linkedin-account-smart-limits.limit-released',
  'linkedin-account-smart-limits.smart-limit-recomputed',
  'linkedin-account-smart-limits.updated',
  // Mirrors a case the adaptive-smart-limits work added to the PHP enum while this
  // change was in flight. Carried here only because the contract-oracle refresh is
  // per service and picks up the whole catalog; the feature itself is not mine.
  'linkedin-account-smart-limits.ceiling-learned',
  'linkedin-connection-requests.sent',
  'linkedin-connection-requests.accepted',
  'linkedin-connection-requests.withdrawn',
  'linkedin-connection-requests.expired-detected',
  'linkedin-connection-requests.resend-available',
  'linkedin-connection-requests.sync-completed',
  'linkedin-connection-invitations.received',
  'linkedin-connection-invitations.accepted',
  'linkedin-connection-invitations.ignored',
  'linkedin-connection-invitations.expired-detected',
  'linkedin-connection-invitations.sync-completed',
  'linkedin-connections.added',
  'linkedin-connections.removed',
  'linkedin-connections.sync-completed',
  'linkedin-followers.added',
  'linkedin-messages.received',
  'linkedin-messages.sent',
  'linkedin-messages.send-failed',
  'linkedin-messages.deleted',
  'linkedin-conversations.created',
  'linkedin-conversations.sync-completed',
  'data-requests.completed',
  'data-requests.failed',
  'linkedin-auto-scrape-runs.completed',
  'linkedin-auto-scrape-runs.failed',
  'linkedin-auto-scrapes.paused',
  'antidetect-browsers.logged-in',
  'antidetect-browsers.login-failed',
  'antidetect-browsers.logged-out',
  'antidetect-browsers.restricted',
  'antidetect-browsers.restriction-lifted',
  // The browser-level twin of linkedin-accounts.account-mismatch (2026-12-07).
  // Payload: sid, team_sid, linkedin_account_sid, signed_in_as (ln_id,
  // ln_member_id, nickname, full_name), error_reason (both members and the fix,
  // in words), observed_at.
  'antidetect-browsers.account-mismatch',
  'antidetect-browsers.started',
  'antidetect-browsers.stopped',
  'antidetect-browsers.start-failed',
  'antidetect-browsers.running-issue',
  'antidetect-browsers.error-investigation',
  'antidetect-browsers.maintenance',
  'antidetect-browsers.proxy-issue',
  'antidetect-browsers.proxy-back-alive',
  'antidetect-browsers.idle',
  'account-shares.created',
  'account-shares.returned',
  'account-shares.recalled',
  'account-shares.failed',
  'account-transfers.completed',
  'account-transfers.failed',
  'webhooks.failed',
  'email-accounts.connected',
  'email-accounts.reconnect-required',
  'email-accounts.connect-error',
  'email-accounts.sending-paused',
  'email-accounts.sending-resumed',
  'email-accounts.disconnected',
  'email-accounts.deleted',
  'email-accounts.sync-completed',
  'email-accounts.subscription-hold-applied',
  'email-accounts.subscription-hold-released',
  // The owner signed the mailbox in through a hosted connect link and its
  // credentials are stored: said at the sign-in, while connected waits for the
  // end of the first sync (2026-11-23; gtm.service.email EmailAccountSignedInEvent).
  // Payload: sid, team_sid, provider, address, status (the mailbox's after the
  // sign-in: connecting while its first sync runs), connected_at, created_by,
  // client_reference (the link's, as request_email_account_connect_link took
  // it; null for a link that carried none) and outcome (created, restored,
  // reconnected, unchanged). The reference is said here alone (2026-11-24):
  // the mailbox keeps no trace of its link and no other email-accounts.*
  // payload has the key.
  'email-accounts.signed-in',
  'email-messages.received',
  'email-messages.sent',
  'email-messages.bounced',
  'email-messages.complained',
  'email-messages.failed',
  'email-messages.deleted',
  'email-messages.updated',
  'email-threads.updated',
  'email-engagements.opened',
  'email-engagements.clicked',
  'email-engagements.unsubscribed',
  'email-account-health.snapshot-captured',
  'email-account-health.score-critical',
  'email-suppressions.created',
  'email-suppressions.deleted',
  'email-tracking-domains.verified',
  'email-tracking-domains.failed',
  'email-sending-domains.verified',
  'email-sending-domains.failed',
  // A workspace's email server is ready: the row's first move to active, never a
  // return from suspended or resizing, never a migrate's new server (2026-11-18;
  // gtm.service.id EmailBoxReadyEvent). Payload: sid, team_sid, name, plan,
  // seats_cap, provisioned_at.
  'email-boxes.ready',
  // An email server suspended for billing on its way to deletion (2026-11-23): one
  // event a step, `suspended` when the clock starts, `three_days`, `one_day`; a final
  // warning that could not be proven delivered is said again with a later day.
  // Payload: sid, team_sid, name, plan, step, reason (payment_failed | unpaid),
  // seats_used (every mailbox on the server, a parked one too), suspended_at,
  // destroy_at (when it is deleted unless it is paid for again).
  'email-boxes.deletion-warning',
  // An email server is gone, for the cause named: deleted, unpaid,
  // subscription_canceled, team_deleted, replaced. Payload: sid, team_sid, name,
  // plan, cause, email_account_sids (the mailboxes that went with it; none for
  // `replaced`, they live on the new machine), destroyed_at.
  'email-boxes.destroyed',
  // A plan change finished on a new machine: the server's sid changed. Payload:
  // sid (the new one), team_sid, replaces_email_box_sid (the old sid), name, plan,
  // seats_cap, provisioned_at.
  'email-boxes.replaced',
  'mass-actions.created',
  'mass-actions.paused',
  'mass-actions.resumed',
  'mass-actions.settled',
  // The all-events wildcard, stored as exactly ["*"]. It is a STANDING
  // subscription, not a snapshot of today's catalog: event types added later
  // start arriving on their own. It may not be mixed into an explicit list, a
  // half-wildcard is refused by the backend (WebhookCreateRequest::eventsWildcardRule).
  '*',
]);


// Optional narrowing applied AFTER event_type matches the events array.
// account_sid is deliberately prefix-agnostic (WebhookFiltersValue): the
// registry is platform-wide, so the same key narrows a LinkedIn account, an
// email account, or any future channel sender.
//
// `where` was accepted by the backend and undeclared here until 2026-08-13: it
// rode the .passthrough() below, so the one mechanism that scopes a subscription
// to a single end user was invisible to every agent reading this schema. It is
// typed as a free-form object rather than a recursive Zod tree on purpose: the
// grammar is genuinely recursive and z.lazy would emit a cyclic $ref into the
// generated public spec. The description carries the whole contract instead.
const WebhookFilters = z.object({
  account_sid: z.string().length(18).optional()
    .describe('char(18) account sid (ln_ac_… / em_ac_…): only deliver events for this account.'),
  where: z.record(z.unknown()).nullable().optional()
    .describe(
      'Payload delivery gate: a FilterAst node tree evaluated against the delivery envelope, '
      + 'so leaves address payload.* plus the envelope fields type and occurred_at. null or absent = no gate. '
      + 'Grammar is strict: unknown keys and atoms are rejected, nesting depth is capped at 5, and a subscription '
      + 'may spend at most 20 leaves (a leaf is one {field, op} node whose op is an object of atoms, {"eq": value}, {"in": [...]}, {"is_null": true}; group / not / any wrappers are free, so a '
      + 'scoped condition like or[not type in [...], leaf] costs two). Use is_null rather than eq: null, which is refused. '
      + 'Errors: filter_grammar_invalid, filter_leaves_limit_exceeded. '
      + 'A filtered-out event is SKIPPED before any webhook_logs row exists, so a gated delivery leaves no trace in the log. '
      + 'Example, routing one hosted connect link to one tenant: '
      + '{"where":{"and":[{"field":"payload.antidetect_browser_sid","op":{"eq":"ab_br_X"}}]}}'
    ),
});
// CLOSED on purpose, and the .passthrough() that used to be here is gone. It existed
// only because `where` was undeclared and had to survive somehow; now that both members
// are typed, the sole thing passthrough still admitted was a MISSPELLING. That is not a
// harmless no-op on this object: the backend stores the typo verbatim and then matches
// subscriptions on the JSON path `filters->account_sid`, which the misspelling leaves
// NULL, so the row falls into the "no narrowing" branch and receives every event for the
// team. The backend now answers 422 `filter_key_unknown` (ValidatesClosedValueObject);
// this keeps the tool schema saying the same thing.

// Item schema: full WebhookDomain field set (webhooks.md #### Domain).
// passthrough keeps forward-compat if the backend adds fields. `secret` is
// masked (null) on every read; the 32-hex value is emitted only in the create
// response (see allowSecretFields on create_webhook), so it is optional here.
const Webhook = z.object({
  sid: z.string(),
  team_sid: z.string(),
  name: z.string(),
  target_url: z.string(),
  // WebhookEventTypeEnum[], deliberately NOT the closed WebhookEventType here.
  // The vocabulary is 108 values and the wildcard, ~3.7KB of JSON schema per
  // occurrence, and every occurrence is registration-time context for every
  // agent that loads the server (KNOWLEDGE §4.32). It is worth paying on create and update, where the
  // backend's in: rule 422s on a token the agent had to guess. It is not worth
  // paying on the read path or in the filter: those values come back FROM the
  // backend, a wrong filter value returns no rows rather than an error, and no
  // agent has to author one. Read side stays a string; write side is closed.
  events: z.array(z.string()),
  // WebhookFiltersValue (JSON): a fixed-shape value object, always `{...}`.
  filters: z.record(z.unknown()),
  secret: z.string().nullable().optional(),
  status: WebhookStatus,
  // Failure-tracking (WebhookDomain; emitted on every read via toDomain()).
  consecutive_failed_attempts: z.number(),                // int, >= 0
  last_failure_at: z.string().nullable(),                 // Carbon|null
  created_by: AccessIdentityValue.passthrough(),
  deleted_by: AccessIdentityValue.passthrough().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  deleted_at: z.string().nullable(),
}).passthrough();

const WebhookCounts = z.object({}).passthrough();

// Synchronous test-send outcome (does NOT write to webhook_logs).
// replay_webhook: the outcomes it may re-arm (default failed + cancelled).
// Mirrors WebhookReplayStatusEnum (lib.common), bridged in tests/enum-parity.
const WebhookReplayStatus = z.enum(['failed', 'cancelled', 'success']);

// The catalog without the subscription wildcard: a replay names real types.
// Built at runtime rather than with `.exclude(['*'])`, which sends tsc into
// TS2589 on a 100-member enum.
const WebhookReplayEventType = z.enum(
  WebhookEventType.options.filter((value) => value !== '*') as [string, ...string[]],
);

const WebhookReplayResult = z.object({
  rows: z.number().int().describe('Deliveries re-armed by this call.'),
  from: z.string(),
  to: z.string(),
  statuses: z.array(WebhookReplayStatus),
  first_scheduled_at: z.string().nullable(),
  last_scheduled_at: z.string().nullable()
    .describe('The backlog is fully dispatched by then: rows - 1 seconds after first_scheduled_at.'),
}).passthrough();

const WebhookTestResult = z.object({
  http_status: z.number().nullable(),
  response_body: z.string().nullable()
    .describe('Always null: an answer is never read back, so a test cannot be turned into a read of what an address serves.'),
  duration_ms: z.number(),
  error_kind: z.enum(['none', 'network', 'timeout', 'tls', 'http_error']),
  error_message: z.string().nullable()
    .describe('What went wrong, the delivery log\'s line: http_503, or the connection error; null on none.'),
  filter_matched: z.boolean().nullable()
    .describe('What filters.where says to sample_envelope, true with no gate; null without a sample.'),
}).passthrough();

const WebhookFilter = z.object({
  sid: filterOp(z.string(), ['eq', 'in']).optional(),
  status: filterOp(WebhookStatus, ['eq', 'in']).optional(),
  events: filterOp(z.string(), ['eq', 'in']).optional()
    .describe('eq: webhooks subscribed to this event type; in: subscribed to ANY of these (JSON-contains on the events array).'),
  'filters.account_sid': filterOp(z.string(), ['eq']).optional()
    .describe('The webhooks narrowed to this account (ln_ac_… / em_ac_…).'),
  name: z.object({
    eq: z.string().optional(),
  }).partial().optional(),
  q: z.string().optional().describe('Full-text over name / target_url.'),
  consecutive_failed_attempts: filterOp(z.number(), ['eq', 'gte', 'lte', 'gt', 'lt']).optional()
    .describe('Consecutive delivery failures (idx_wh_team_consecutive): the "close to failing" axis.'),
  last_failure_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt']).optional()
    .describe('Timestamp of the most recent failed delivery (idx_wh_team_last_failure).'),
  created_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt']).optional(),
  updated_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt']).optional(),
  deleted_at: filterOp(z.string(), ['gte', 'lte']).optional(),
  deleted: z.boolean().optional().describe('true = include soft-deleted rows; default excludes them.'),
}).partial();

const WebhookInclude = z.enum([
  'latest_webhook_logs',
  // {deliveries_24h, last_delivery_at, last_response_code}: the 24h column and
  // the "last delivery 38m ago \u00b7 200" cell. Only EXECUTED attempts move the
  // last_* pair, so a pending row leaves them where they were.
  'delivery_stats',
]);

const WebhookSortable = z.enum(['created_at', 'updated_at', 'name']);

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const DANGER = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
const DANGER_IDEM = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

const base = {
  service: 'orchestration',
  entity: 'webhooks',
  mount: 'orchestration.webhooks',
} as const;

export const webhooksTools: ToolDefinition[] = [
  {
    ...base,
    name: 'search_webhooks',
    description:
      "List webhook subscriptions owned by the caller's team with filter, sort and cursor pagination. Filter by status, subscribed event type (events eq, or in for any of several), account narrowing or name; include: [\"latest_webhook_logs\"] for the recent-delivery view. secret is masked (null) on every read. Use this to find a webhook sid before calling webhook-scoped tools. Refused with 403 account_slice_not_served for a key or member limited to selected accounts.",
    toolClass: 'typical',
    route: { service: 'orchestration', method: 'POST', pathTemplate: '/api/webhooks/search' },
    operation: 'search',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    inputSchema: McpSearchRequestSchema(WebhookFilter, WebhookInclude, WebhookSortable),
    outputSchema: McpSearchResponse(Webhook, undefined, WebhookCounts),
    annotations: { title: 'Search webhooks', ...RO },
  },
  {
    ...base,
    name: 'test_webhook',
    description:
      'Synchronously POST a synthetic payload to the webhook target_url and return the receiver response (HTTP status, duration, error kind, error message). sample_envelope dry-runs filters.where: filter_matched says if that event would be delivered. Verifies endpoint health / signature handling without waiting for a real event; does NOT write to webhook_logs and does NOT affect the consecutive-failure counter. Allowed while status=failed (revival flow); rejected while status=off. Rate-limited to 10 calls/min per webhook. Outward live HTTP probe.',
    toolClass: 'complex',
    route: { service: 'orchestration', method: 'POST', pathTemplate: '/api/webhooks/{sid}/test', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    inputSchema: z.object({
      sid: SID,
      override_event_type: z.string().optional()
        .describe('Test with a specific event type payload shape (default: webhooks.test synthetic).'),
      sample_envelope: z.record(z.unknown()).optional()
        .describe('An envelope to judge against filters.where, e.g. {"type": "email-messages.sent", "payload": {"status": "sent"}}. Only filter_matched reads it; the POST stays the synthetic one.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(Webhook, WebhookTestResult),
    annotations: { title: 'Test webhook', ...DANGER },
  },
  {
    ...base,
    name: 'replay_webhook',
    description:
      "Put the deliveries a broken endpoint left behind back on the wire: every webhook_logs row of this webhook created inside [from, to] whose status is in statuses (default failed + cancelled; success re-fires delivered events, opt-in) goes back to pending, oldest first, one row per second, and the normal scheduler delivers it under the same webhook_log_sid. Cancelled rows come back only when the platform cancelled them (webhook_failed / webhook_disabled / webhook_deleted), never an operator's manual cancel; rows in flight are never touched. from is required; the window spans at most 30 days and one call re-arms at most 5000 rows, refused with the cap named beyond either (narrow the window or statuses). Requires status=on: re-enable a failed webhook first (update_webhook status:'on'). Rate-limited to 10 calls/min per webhook. Re-delivers real events; state-changing.",
    toolClass: 'complex',
    route: { service: 'orchestration', method: 'POST', pathTemplate: '/api/webhooks/{sid}/replay', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    inputSchema: z.object({
      sid: SID,
      from: z.string().describe('ISO 8601: the oldest created_at to re-arm. Required, a replay re-fires real deliveries.'),
      to: z.string().optional().describe('ISO 8601; default now.'),
      statuses: z.array(WebhookReplayStatus).min(1).optional()
        .describe("Default ['failed', 'cancelled']. success is opt-in."),
      event_types: z.array(WebhookReplayEventType).min(1).optional().describe('Default: every type.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(Webhook, WebhookReplayResult),
    annotations: { title: 'Replay webhook deliveries', ...DANGER },
  },
  {
    ...base,
    name: 'get_webhook',
    description: 'Fetch a single webhook by sid. Use include: ["latest_webhook_logs"] for the recent delivery view. secret is masked (null) on reads.',
    toolClass: 'trivial',
    route: { service: 'orchestration', method: 'GET', pathTemplate: '/api/webhooks/{sid}', sidParam: 'sid' },
    operation: 'get',
    envelope: 'get',
    availability: 'ga',
    dangerous: false,
    inputSchema: McpGetRequestSchema('wh_hk_', WebhookInclude),
    outputSchema: McpGetResponse(Webhook),
    annotations: { title: 'Get webhook', ...RO },
  },
  {
    ...base,
    name: 'update_webhook',
    description:
      "Patch a webhook. Editable fields: name, target_url, events, filters, status. status:'on' on a failed webhook resets the consecutive-failure counter and resumes deliveries, but re-issues nothing: the rows the disable cancelled come back with replay_webhook. status:'failed' cannot be set manually. events and filters are FULL replacements, not merges. secret is NOT writable here (rotation is admin-internal). State-changing.",
    toolClass: 'typical',
    route: { service: 'orchestration', method: 'PATCH', pathTemplate: '/api/webhooks/{sid}', sidParam: 'sid' },
    operation: 'update',
    envelope: 'update',
    availability: 'ga',
    dangerous: true,
    inputSchema: z.object({
      sid: SID,
      name: z.string().min(1).max(255).optional(),
      target_url: z.string().max(2048).optional().describe('https:// only, public IP only.'),
      events: z.array(WebhookEventType).min(1).optional()
        .describe('Full replacement; WebhookEventTypeEnum values.'),
      filters: WebhookFilters.nullable().optional().describe('Full replacement; null or {} clears the narrowing so every subscribed event is delivered again.'),
      status: z.enum(['on', 'off']).optional().describe("on | off only; 'failed' is platform-set."),
      ...usageMetaField,
    }),
    outputSchema: McpUpdateResponse(Webhook),
    annotations: { title: 'Update webhook', ...DANGER_IDEM },
  },
  {
    ...base,
    name: 'create_webhook',
    description:
      'Create a webhook subscription endpoint. The server generates a 32-char hex secret and returns it ONCE in this response (masked on every subsequent read). Store it client-side for HMAC verification. target_url must be https:// and public (non-RFC1918); each events[] value is validated against WebhookEventTypeEnum; the same target_url cannot be registered twice per team. State-changing. A key or member limited to selected accounts is refused (403 account_slice_not_served): use one that is not limited and narrow the webhook with filters.account_sid.',
    toolClass: 'typical',
    route: { service: 'orchestration', method: 'POST', pathTemplate: '/api/webhooks' },
    operation: 'create',
    envelope: 'create',
    availability: 'ga',
    dangerous: true,
    allowSecretFields: ['secret'],
    inputSchema: z.object({
      name: z.string().min(1).max(255),
      target_url: z.string().max(2048).describe('https:// only, public IP only.'),
      events: z.array(WebhookEventType).min(1)
        .describe('At least one WebhookEventTypeEnum value.'),
      filters: WebhookFilters.optional().describe('Optional narrowing (e.g. status, events).'),
      ...usageMetaField,
    }),
    outputSchema: McpCreateResponse(Webhook),
    annotations: { title: 'Create webhook', ...DANGER },
  },
  {
    ...base,
    name: 'delete_webhook',
    description:
      'Soft-delete a webhook (deleted_at set; webhook stops matching new events). Existing webhook_logs remain queryable but un-retryable; pending / retrying deliveries are cancelled. Destructive and one-way (no API undo).',
    toolClass: 'trivial',
    route: { service: 'orchestration', method: 'DELETE', pathTemplate: '/api/webhooks/{sid}', sidParam: 'sid' },
    operation: 'delete',
    envelope: 'delete_simple',
    availability: 'ga',
    dangerous: true,
    inputSchema: McpSimpleDeleteRequestSchema('wh_hk_'),
    outputSchema: McpSimpleDeleteResponse,
    annotations: { title: 'Delete webhook', ...DANGER_IDEM },
  },
];
