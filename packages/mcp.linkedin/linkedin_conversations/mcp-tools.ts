// Entity: LinkedIn Conversation (gtm.service.linkedin)
// Source of truth: product/research/gtm.service.linkedin/entities/linkedin_conversations.md
// Format: registry v2, where each tool carries route metadata so the generic
// dispatcher can drive it. The worker splits these tools across the messaging,
// conversations and recruiter mounts.

import { z } from 'zod';
import type { ToolDefinition } from '@gtm/mcp-runtime/types';
import {
  filterOp,
  usageMetaField,
  McpActionResponse,
  McpAsyncActionResponse,
  McpGetRequestSchema,
  McpGetResponse,
  McpMetricsResponse,
  McpSearchRequestSchema,
  McpSearchResponse,
} from '@gtm/mcp-shared';

const SID = z.string().length(18).startsWith('ln_cv_')
  .describe('LinkedIn conversation sid (ln_cv_…).');
const ACCOUNT_SID = z.string().length(18).startsWith('ln_ac_')
  .describe('LinkedIn account sid (ln_ac_…).');

const MessengerType = z.enum(['linkedin', 'sales_navigator', 'recruiter'])
  .describe('Messenger surface: the basic LinkedIn messenger, Sales Navigator, or the LinkedIn Recruiter inbox (the threads a recruiter seat owns; the counterpart is a recruiter_id).');

// Metrics window: required half-open [from, to), ≤ 90 days.
const Period = z.object({
  from: z.string().datetime().describe('ISO 8601 UTC start (inclusive).'),
  to: z.string().datetime().describe('ISO 8601 UTC end (exclusive); must be after from; window ≤ 90 days.'),
}).describe('Metrics time window.');

// Item projection: every field of LinkedinConversationDomain (research §Domain).
// Base scalar/JSON columns are always serialized (present keys; only nullable when
// the Domain type is `| null`); .passthrough() keeps forward-compat keys valid.
const LinkedinConversation = z.object({
  sid: z.string(),
  team_sid: z.string(),
  linkedin_account_sid: z.string(),
  conversation_hash: z.string()
    .describe('LinkedIn\'s OWN thread id, the 2-…== value that appears in a messaging URL and in every raw wire payload. Not our sid. This is the id a user has in hand when they name a thread, so filter.conversation_hash is how you turn it into a conversation sid.'),
  messenger_type: MessengerType,
  ln_member_id: z.string().nullable(),
  ln_id: z.string().nullable(),
  sn_id: z.string().nullable(),
  recruiter_id: z.string().nullable()
    .describe("The counterpart's LinkedIn Recruiter (talent) profile id (AEMAA…): the ONLY id a messenger_type='recruiter' thread carries, and what send_linkedin_recruiter_message dispatches as the reply recipient. It does not decode to ln_member_id. Null on the other two surfaces."),
  nickname: z.string().nullable(),
  // Denormalized attendee list (JSON [ro]); NULL for group/system threads never populated.
  // Each participant field is documented optional; kept nullable+optional for live JSON.
  participants: z.array(z.object({
    company_ln_id: z.string().optional().describe('Numeric company page ID when the participant is a page mailbox.'),
    participant_type: z.string().optional().describe('LinkedIn participant kind for a display-only counterpart, such as custom or organization.'),
    ln_member_id: z.string().nullable().optional(),
    ln_id: z.string().nullable().optional(),
    sn_id: z.string().nullable().optional(),
    recruiter_id: z.string().nullable().optional(),
    nickname: z.string().nullable().optional(),
    full_name: z.string().nullable().optional(),
    headline: z.string().nullable().optional(),
    picture_url: z.string().nullable().optional(),
  }).passthrough()).nullable(),
  is_group: z.boolean().nullable()
    .describe('LinkedIn\'s own group flag (2026-09-24). true = a group thread: the counterpart fields above are null and participants holds every other member. null = not observed yet (a row synced before the flag was stored).'),
  title: z.string().nullable()
    .describe('The group\'s name as LinkedIn shows it (max 256), refreshed by every conversations sync; null on a 1:1 thread and on a group nobody named.'),
  // [ro]: notifications muted on LinkedIn (raw notificationStatus === "MUTE"); synced from the
  // basic get-conversations wire and optimistically mirrored by the mute verb. NULL = unknown /
  // never synced (Sales Navigator threads never carry it).
  is_muted: z.boolean().nullable(),
  is_sponsored: z.boolean().nullable()
    .describe('True for a sponsored conversation in the LinkedIn inbox. Personal InMail is false. Null if the inbox has not reported this flag.'),
  can_reply: z.boolean().nullable()
    .describe('Whether LinkedIn or Recruiter allows a free-text reply. Skip text replies when false, even if the ad offers buttons. Null means unknown.'),
  unread_count: z.number().int().nullable()
    .describe('LinkedIn\'s own unread counter for the thread, synced from both messenger wires. A LEVEL, not a high-water mark: reading the thread elsewhere lowers it. null = never synced, which is not the same as a synced 0. mark-read / mark-unread mirror it immediately (read sets 0; unread sets a floor of 1, because after the verb all we truly know is "more than zero").'),
  event_count: z.number(),
  last_activity_at: z.string().nullable(),
  last_stored_message_at: z.string().nullable(),
  last_message_sync_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  deleted_at: z.string().nullable(),
}).passthrough();

// Period-bound metrics (declared in research §metrics; both always present, int >= 0).
const LinkedinConversationMetrics = z.object({
  new_conversations_count: z.number().int(),
  active_count: z.number().int(),
}).passthrough();

const LinkedinConversationIncludeEnum = z.enum(['linkedin_account', 'last_messages']);
const LinkedinConversationSortableFieldEnum = z.enum([
  'last_activity_at',
  'event_count',
  'last_message_sync_at',
]);
const LinkedinConversationGroupableFields = z.enum([
  'messenger_type',
  'linkedin_account_sid',
]).describe('Field to group metrics by. One field per request.');

const LinkedinConversationFilter = z.object({
  q: z.string().describe('Full-text LIKE over nickname (the only free-text column).'),
  sid: filterOp(z.string(), ['eq', 'in']),
  linkedin_account_sid: filterOp(z.string(), ['eq', 'in']),
  messenger_type: filterOp(MessengerType, ['eq', 'ne', 'in', 'nin']),
  conversation_hash: filterOp(z.string(), ['eq', 'in'])
    .describe('Exact match on LinkedIn\'s own thread id (the 2-…== value from a messaging URL or a raw payload). THE way to resolve a thread the user named by id into its sid: filter.conversation_hash.eq, never q (which only LIKEs nickname) and never sid (our ln_cv_ space). Unique per (linkedin_account_sid, messenger_type), so pass the account too when the same thread could exist on both surfaces.'),
  ln_id: filterOp(z.string(), ['eq', 'ne', 'in', 'nin', 'is_null']),
  ln_member_id: filterOp(z.string(), ['eq', 'ne', 'in', 'nin', 'is_null']),
  sn_id: filterOp(z.string(), ['eq', 'ne', 'in', 'nin', 'is_null']),
  recruiter_id: filterOp(z.string(), ['eq', 'ne', 'in', 'nin', 'is_null']),
  recruiter_contract_id: filterOp(z.string(), ['eq', 'ne', 'in', 'nin', 'is_null'])
    .describe('The Recruiter contract the thread was synced or sent under (a seat holder with several contracts switches with select_recruiter_contract; each contract is its own inbox). Null off the recruiter surface and on rows synced before 2026-09-19.'),
  nickname: filterOp(z.string(), ['eq', 'in', 'is_null']),
  is_muted: filterOp(z.boolean(), ['eq', 'ne', 'is_null']),
  is_sponsored: filterOp(z.boolean(), ['eq', 'ne', 'is_null']),
  can_reply: filterOp(z.boolean(), ['eq', 'ne', 'is_null']),
  is_group: filterOp(z.boolean(), ['eq', 'ne', 'is_null'])
    .describe('A group chat (2026-09-24). is_null:true finds threads synced before the flag existed, which read as 1:1 until their next sync.'),
  unread_count: filterOp(z.number().int(), ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'is_null'])
    .describe('The unread-only inbox view is unread_count gt 0. is_null:true finds threads that have never synced the counter.'),
  event_count: filterOp(z.number().int(), ['eq', 'ne', 'gte', 'lte', 'gt', 'lt']),
  last_activity_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt', 'is_null']),
  last_stored_message_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt', 'is_null']),
  last_message_sync_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt', 'is_null']),
  created_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt']),
  updated_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt']),
  deleted_at: filterOp(z.string(), ['is_null', 'gte', 'lte']),
}).partial();

// METRICS takes ONE axis, and that narrowness is the contract rather than an
// oversight. LinkedinConversationService::metrics() builds no
// LinkedinConversationFilter: it reads filter.linkedin_account_sid off the
// input, bounds created_at by the period and aggregates. Any other axis offered
// here would be accepted and then dropped by the aggregation, so the agent would
// read unfiltered numbers as the answer to a filtered question and have no way
// to tell. Slice the other dimensions with search instead.
const LinkedinConversationMetricsFilter = LinkedinConversationFilter
  .pick({ linkedin_account_sid: true }).required().strict();

// The group verbs (add / remove participants, rename) dispatch through the tracked
// path: a LinkedIn refusal throws (409 linkedin_refused or an account-level code),
// so the only status that ever rides back is success, with the audit row's sid.
const GroupVerbResult = z.object({
  status: z.literal('success').describe('The only value this verb answers with: a refusal is a typed error, never a status.'),
  activity_log_sid: z.string().nullable().describe('The linkedin-account-activity-log row of the call (ln_al_).'),
  targets_resolved_via: z.array(z.enum(['ledger', 'corpus', 'browser']).nullable()).optional()
    .describe('How each target was resolved to the id the wire takes, in the order given: null = nothing to resolve, ledger / corpus = known for free, browser = ONE extra LinkedIn request was made for that target.'),
}).passthrough();

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
// A live-dispatch read: it fetches from LinkedIn in-request through the account's
// browser, which cold-starts a stopped or idle one (about 50 s, or 503
// browser_starting) and releases that account's overdue syncs. Not a read-only
// tool in the MCP sense, whatever its verb says (the audit report of 2026-09-16,
// item 11): a client that auto-approves readOnlyHint tools must not run it blind.
const LIVE_READ = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const ACT = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DANGER = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const base = {
  service: 'linkedin',
  entity: 'linkedin_conversations',
  mount: 'linkedin.messaging',
} as const;

export const linkedinConversationsTools: ToolDefinition[] = [
  {
    ...base,
    name: 'search_linkedin_conversations',
    description:
      'Search stored LinkedIn, Sales Navigator and Recruiter threads. Filter by account, contact IDs, messenger_type, event count or activity and sync times. Use filter {"can_reply": {"eq": true}} for known text replies and filter {"is_sponsored": {"eq": false}} to exclude ads and unknowns in the regular inbox. For a LinkedIn thread ID (2-...==), use filter {"conversation_hash": {"eq": "<hash>"}}. The q field only searches nicknames. Supports sorting, cursor pagination and include[] for the parent account and last 50 messages. Live rows by default. Set page_size to 0 for a count.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-conversations/search' },
    operation: 'search',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    inputSchema: McpSearchRequestSchema(LinkedinConversationFilter, LinkedinConversationIncludeEnum, LinkedinConversationSortableFieldEnum, 200),
    outputSchema: McpSearchResponse(LinkedinConversation),
    annotations: { title: 'Search LinkedIn conversations', ...RO },
  },
  {
    ...base,
    name: 'get_linkedin_conversation',
    description:
      'Get a stored conversation by sid, including participants, is_sponsored and can_reply. When can_reply is false, skip text replies. Null means unknown. This read uses no LinkedIn limit.',
    toolClass: 'trivial',
    route: { service: 'linkedin', method: 'GET', pathTemplate: '/api/linkedin-conversations/{sid}', sidParam: 'sid' },
    operation: 'get',
    envelope: 'get',
    availability: 'ga',
    dangerous: false,
    inputSchema: McpGetRequestSchema('ln_cv_', LinkedinConversationIncludeEnum),
    outputSchema: McpGetResponse(LinkedinConversation),
    annotations: { title: 'Get LinkedIn conversation', ...RO },
  },
  {
    ...base,
    name: 'get_linkedin_conversations_metrics',
    description:
      'Period-bound conversation aggregates for one account (new_conversations_count, active_count) with an optional group_by axis. Requires period {from,to} (≤ 90 days) and filter.linkedin_account_sid - that is the ONLY filter axis the aggregation applies, unlike search. Returns the counts block alongside.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-conversations/metrics' },
    operation: 'metrics',
    envelope: 'metrics',
    availability: 'ga',
    dangerous: false,
    inputSchema: z.object({
      filter: LinkedinConversationMetricsFilter.describe('Row scope; linkedin_account_sid is REQUIRED (422 without it).'),
      period: Period,
      group_by: LinkedinConversationGroupableFields.optional().describe('Optional single split axis.'),
      ...usageMetaField,
    }),
    outputSchema: McpMetricsResponse(LinkedinConversationMetrics),
    annotations: { title: 'Get LinkedIn conversations metrics', ...RO },
  },
  {
    ...base,
    name: 'sync_my_linkedin_conversations',
    description:
      'Start a background sync run that reconciles the full basic-LinkedIn-messenger thread directory for one account. ASYNC: returns a pending ref (sync_run_sid) to poll; changed threads have their messages pulled inline. Use for initial backfill / full reconciliation; for a fresh inbox head use get_my_latest_linkedin_conversations.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-conversations/sync-my-linkedin-conversations' },
    operation: 'action',
    envelope: 'action_async',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ linkedin_account_sid: ACCOUNT_SID, ...usageMetaField }),
    outputSchema: McpAsyncActionResponse(LinkedinConversation),
    annotations: { title: 'Sync my LinkedIn conversations', ...ACT },
  },
  {
    ...base,
    name: 'sync_my_sales_navigator_conversations',
    description:
      'Start a background sync run that reconciles the full Sales Navigator thread directory for one account. ASYNC: returns a pending ref to poll. Separate sync_type and cadence from the basic-LinkedIn sync so SN-only lanes never touch basic-messenger rate limits.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-conversations/sync-my-sales-navigator-conversations' },
    operation: 'action',
    envelope: 'action_async',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ linkedin_account_sid: ACCOUNT_SID, ...usageMetaField }),
    outputSchema: McpAsyncActionResponse(LinkedinConversation),
    annotations: { title: 'Sync my Sales Navigator conversations', ...ACT },
  },
  {
    ...base,
    name: 'get_linkedin_conversations_with_person',
    mount: 'linkedin.conversations',
    description:
      'Ask LinkedIn for the basic-messenger conversations between one team account and one person. Supply linkedin_account_sid and at least one person identifier, preferably ln_id. Refreshes only matching threads and returns their stored sids in LinkedIn order. No cursor or message bodies. An empty list means LinkedIn returned no matches. Pass items[].item.sid as linkedin_conversation_sid to get_my_latest_linkedin_messages to read a thread.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-conversations/get-with-person' },
    operation: 'action',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_account_sid: ACCOUNT_SID,
      ln_id: z.string().max(128).nullable().optional().describe('LinkedIn profile ID of the other person (ACoAA…).'),
      sn_id: z.string().max(128).nullable().optional().describe('Sales Navigator ID of the same person.'),
      recruiter_id: z.string().max(128).nullable().optional().describe('Recruiter profile ID of the same person.'),
      ln_member_id: z.string().max(64).nullable().optional().describe('Member number, as digits or urn:li:member:<n>.'),
      public_identifier: z.string().max(2048).nullable().optional().describe('Profile slug, link or ID. Resolution may require one extra profile read on this account.'),
      ...usageMetaField,
    }),
    outputSchema: McpSearchResponse(LinkedinConversation).extend({
      target_resolved_via: z.enum(['ledger', 'corpus', 'browser']).nullable()
        .describe('How the recipient profile ID was found. Null when supplied directly. Only browser costs an extra profile read.'),
    }),
    annotations: { title: 'Find LinkedIn conversations with a person', ...LIVE_READ },
  },
  {
    ...base,
    name: 'get_my_latest_linkedin_conversations',
    description:
      "Always-fresh head read of the basic-LinkedIn-messenger thread list for one account (§5.8 foreground refresh, then the last N threads from the refreshed DB, last_activity_at DESC). Never serves stale data: it 429s with bucket_saturated / sync_in_progress instead. Use before an inbox decision; use sync_my_linkedin_conversations for full backfill. Runs through the account's browser: a stopped or idle one is cold-started first (about 50 s, or 503 browser_starting), which also releases that account's overdue syncs.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-conversations/get-my-latest' },
    operation: 'action',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_account_sid: ACCOUNT_SID,
      page_size: z.number().int().min(1).max(100).optional().describe('N returned, 1..100, default 50.'),
      cursor: z.string().nullable().optional().describe('Opaque; pagination over the refreshed head.'),
      ...usageMetaField,
    }),
    outputSchema: McpSearchResponse(LinkedinConversation),
    annotations: { title: 'Get my latest LinkedIn conversations', ...LIVE_READ },
  },
  {
    ...base,
    name: 'get_my_latest_linkedin_conversations_sales_nav',
    description:
      "Sales Navigator variant of get_my_latest_linkedin_conversations: always-fresh head read of the SN thread list for one account (§5.8 refresh-then-return). Same hard-429 guards; returns messenger_type='sales_navigator' rows. Runs through the account's browser: a stopped or idle one is cold-started first (about 50 s, or 503 browser_starting), which also releases that account's overdue syncs.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-conversations/get-my-latest-sales-nav' },
    operation: 'action',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_account_sid: ACCOUNT_SID,
      page_size: z.number().int().min(1).max(100).optional().describe('N returned, 1..100, default 50.'),
      cursor: z.string().nullable().optional().describe('Opaque; pagination over the refreshed head.'),
      ...usageMetaField,
    }),
    outputSchema: McpSearchResponse(LinkedinConversation),
    annotations: { title: 'Get my latest Sales Navigator conversations', ...LIVE_READ },
  },
  {
    ...base,
    mount: 'linkedin.recruiter',
    name: 'sync_my_recruiter_conversations',
    description:
      "Start a background sync run that reconciles the LinkedIn Recruiter inbox (the talent mailbox a recruiter seat owns) for one account: messenger_type='recruiter' threads with the candidate's recruiter_id, their messages drained inline. ASYNC: returns a pending ref to poll. Needs a Recruiter seat on the account AND its stamped seat number (422 recruiter_required / recruiter_seat_unresolvable otherwise; check_linkedin_account_premium_subscription with checks: ['recruiter'] refreshes both). Walks the INBOX tab and then UNRESOLVED (a thread this seat opened sits there until the candidate replies), never ARCHIVED or SCHEDULED. Separate sync_type and cadence from the two other messengers.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-conversations/sync-my-recruiter-conversations' },
    operation: 'action',
    envelope: 'action_async',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ linkedin_account_sid: ACCOUNT_SID, ...usageMetaField }),
    outputSchema: McpAsyncActionResponse(LinkedinConversation),
    annotations: { title: 'Sync my Recruiter conversations', ...ACT },
  },
  {
    ...base,
    mount: 'linkedin.recruiter',
    name: 'get_my_latest_linkedin_conversations_recruiter',
    description:
      "LinkedIn Recruiter variant of get_my_latest_linkedin_conversations: always-fresh head read of the recruiter inbox for one account (§5.8 refresh-then-return over the talent wire, page size fixed at 15 by that wire). Same hard-429 guards; returns messenger_type='recruiter' rows whose recruiter_id is the candidate. Needs a Recruiter seat and its stamped seat number (422 recruiter_required / recruiter_seat_unresolvable). Runs through the account's browser: a stopped or idle one is cold-started first (about 50 s, or 503 browser_starting), which also releases that account's overdue syncs.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-conversations/get-my-latest-recruiter' },
    operation: 'action',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_account_sid: ACCOUNT_SID,
      page_size: z.number().int().min(1).max(100).optional().describe('N returned, 1..100, default 50 (the wire refresh itself pages 15 at a time).'),
      cursor: z.string().nullable().optional().describe('Opaque; pagination over the refreshed head.'),
      ...usageMetaField,
    }),
    outputSchema: McpSearchResponse(LinkedinConversation),
    annotations: { title: 'Get my latest Recruiter conversations', ...LIVE_READ },
  },
  {
    ...base,
    name: 'mark_linkedin_conversation_read',
    description:
      "Mark a conversation thread as read on LinkedIn's side (outward action). LinkedIn-side effect only, no stored read-state changes; the audit rides an activity-log row. Idempotent; safe to retry.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-conversations/{sid}/mark-read', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'messaging_general',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ sid: SID, ...usageMetaField }),
    outputSchema: McpActionResponse(LinkedinConversation),
    annotations: { title: 'Mark conversation read', ...DANGER },
  },
  {
    ...base,
    name: 'mark_linkedin_conversation_unread',
    description:
      "Mark a conversation thread as unread on LinkedIn's side (outward action), the hand-back-to-human signal after an agent triaged a thread. LinkedIn-side effect only; no stored read-state changes.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-conversations/{sid}/mark-unread', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'messaging_general',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ sid: SID, ...usageMetaField }),
    outputSchema: McpActionResponse(LinkedinConversation),
    annotations: { title: 'Mark conversation unread', ...DANGER },
  },
  {
    ...base,
    name: 'mute_linkedin_conversation',
    description:
      "Mute or unmute one thread's notifications on LinkedIn (outward action). Pass the conversation sid + mute (true = mute, default; false = unmute); the change is dispatched to LinkedIn and mirrored on the stored row.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-conversations/{sid}/mute', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'messaging_general',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      mute: z.boolean().optional().describe('true = mute (default), false = unmute.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinConversation),
    annotations: { title: 'Mute conversation', ...DANGER },
  },
  {
    ...base,
    name: 'delete_linkedin_conversation_on_linkedin',
    description:
      "Delete one thread from this account's OWN LinkedIn mailbox (wire delete-conversation, matrix row 110). Counterpart mailboxes keep their full copies and no message is recalled: the opposite blast radius of delete_linkedin_message_on_linkedin, which recalls ONE message for everyone. Irreversible on the wire (LinkedIn resurrects the thread only when a counterpart writes again), so not a mass action. Pass the conversation sid; the LinkedIn-side delete runs first and the stored row is soft-deleted only on a confirmed success (the next sync converges to the same state). Voyager basic messenger only: a Sales Navigator thread is refused 422 messenger_type_mismatch, a thread not yet synced to its real 2-... hash is refused 422 conversation_not_deletable, an already deleted one 422 conversation_deleted. Spends the messaging_general bucket.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-conversations/{sid}/delete-on-linkedin', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'messaging_general',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinConversation, z.object({ status: z.string().describe('The browser task\'s terminal status: success when the thread is gone from the mailbox.') }).passthrough()),
    annotations: { title: 'Delete conversation on LinkedIn', ...DANGER },
  },
  {
    ...base,
    name: 'add_linkedin_conversation_participants',
    description:
      'Add one or more members to an existing thread on LinkedIn (outward action). Pass the conversation sid + participant_ln_ids (1..20 bare LinkedIn profile ids, the ACoA... ln_id of a connection or conversation participant; never a urn: string, the SDK wraps the id itself and a URN is wrapped twice and refused); a 1:1 thread is promoted to a group. item is the stored thread as it was before the call (the participant list follows on the next inbox sync); result carries status success and the activity_log_sid of the call. A LinkedIn refusal is a typed error (409 linkedin_refused, or the account-level 409 / 422 codes), never a success with a failed status.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-conversations/{sid}/add-participants', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'messaging_general',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      participant_ln_ids: z.array(z.string().min(1).max(2048)).min(1).max(20).describe('The members to add, 1..20, each by any identifier: a profile id (ACoA...), urn:li:fsd_profile:<id>, a Sales Navigator id, a slug or a profile link. Each resolves to the bare profile id the wire takes; result.targets_resolved_via lists how, in this order.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinConversation, GroupVerbResult),
    annotations: { title: 'Add conversation participants', ...DANGER },
  },
  {
    ...base,
    name: 'remove_linkedin_conversation_participants',
    description:
      'Remove one or more members from a group thread on LinkedIn (outward action). Pass the conversation sid + participant_ln_ids (1..20 bare LinkedIn profile ids, the ACoA... ln_id; never a urn: string, the SDK wraps the id itself). item is the stored thread as it was before the call (the participant list follows on the next inbox sync); result carries status success and the activity_log_sid of the call. A LinkedIn refusal is a typed error (409 linkedin_refused, or the account-level 409 / 422 codes), never a success with a failed status.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-conversations/{sid}/remove-participants', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'messaging_general',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      participant_ln_ids: z.array(z.string().min(1).max(2048)).min(1).max(20).describe('The members to remove, 1..20, each by any identifier: a profile id (ACoA...), urn:li:fsd_profile:<id>, a Sales Navigator id, a slug or a profile link. Each resolves to the bare profile id the wire takes; result.targets_resolved_via lists how, in this order.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinConversation, GroupVerbResult),
    annotations: { title: 'Remove conversation participants', ...DANGER },
  },
  {
    ...base,
    name: 'rename_linkedin_conversation',
    description:
      'Rename a group thread on LinkedIn (outward action). Pass the conversation sid + the new title (1..256 chars). Group threads only: LinkedIn refuses a 1:1 thread, and that refusal is a typed error (409 linkedin_refused), never a success with a failed status. item is the stored thread as it was before the call (the title follows on the next inbox sync); result carries status success and the activity_log_sid of the call.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-conversations/{sid}/rename', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'messaging_general',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      title: z.string().min(1).max(256).describe('New group thread title (1..256 chars).'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinConversation, GroupVerbResult),
    annotations: { title: 'Rename conversation', ...DANGER },
  },
];
