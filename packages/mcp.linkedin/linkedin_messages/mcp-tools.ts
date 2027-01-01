// Entity: LinkedIn Message (gtm.service.linkedin)
// Source of truth: product/research/gtm.service.linkedin/entities/linkedin_messages.md
// Format: registry v2, where each tool carries route metadata so the generic
// dispatcher can drive it. The tools in the linkedin-messages route group
// share the /mcp/linkedin/messaging mount with linkedin-conversations, except
// the two Recruiter verbs, which ride on /mcp/linkedin/recruiter (check-sent is
// mounted there too, see apps/worker/src/mounts.config.ts).

import { z } from 'zod';
import type { ToolDefinition } from '@gtm/mcp-runtime/types';
import {
  filterOp,
  usageMetaField,
  McpActionResponse,
  McpMetricsResponse,
  McpSearchRequestSchema,
  McpSearchResponse,
} from '@gtm/mcp-shared';

const SID = z.string().length(18).startsWith('ln_ms_')
  .describe('LinkedIn message sid (ln_ms_…).');
const ACCOUNT_SID = z.string().length(18).startsWith('ln_ac_')
  .describe('LinkedIn account sid (ln_ac_…).');
const MESSAGE_SID = z.string().length(18).startsWith('ln_ms_')
const CONVERSATION_SID = z.string().length(18).startsWith('ln_cv_')
  .describe('LinkedIn conversation sid (ln_cv_…).');

const MessengerType = z.enum(['linkedin', 'sales_navigator', 'recruiter'])
  .describe('Messenger surface: the basic LinkedIn messenger, Sales Navigator, or the LinkedIn Recruiter inbox.');
const LinkedinMessageLinkedinType = z.enum(['message', 'inmail', 'connection_note', 'system'])
  .describe('Channel sub-kind: regular DM / premium InMail / system-seeded connection note / a notice LinkedIn posted into the thread on someone\'s action (system: a rename, a member added or removed, a member leaving; the body is LinkedIn\'s own sentence, the sender the acting member; not a message: it takes no reaction and no recall, draw it as history).');
const LinkedinMessageDirection = z.enum(['inbox', 'outbox'])
  .describe('Direction relative to our account: received / sent.');
const LinkedinMessageAutomation = z.enum(['auto', 'manual', 'synced'])
  .describe("Writer provenance: a sequence runner (auto), a person through a send tool (manual), or the messages sync (synced). An invitation note is a synced row labelled linkedin_type=connection_note; the 'connect' value left on 2026-09-20 with the seeders that were its only writer and never shipped.");

// BREAKING, 2026-08-13: the outbound attachment element is the WIRE's shape now.
// It used to be published as {name, path(https), size} with a promise that the
// plugin downloaded from `path`. No wire has ever taken that: the node reads
// file_base64 / file_byte_size / file_name / file_type, its RPC map declares all
// four non-optional, and the plugin hands them straight to media.uploadFile. So a
// caller who followed this schema did not lose the attachment, they lost the SEND:
// the upload dereferenced the missing members and threw before createMessage ran.
// No alias was kept, because the old shape could never have worked.
//
// `file_url` is OUR addition on top of an unchanged wire, the same arrangement
// send_linkedin_voice_message already has: the backend fetches the URL
// server-side (through the same SSRF guard as create_linkedin_post media: https
// only, public hosts only, streamed under the budget), base64s it, and fills in
// the members the caller left out. Prefer it over inlining base64 in JSON.
const Attachment = z.object({
  file_base64: z.string().min(1).optional()
    .describe('The file itself: a data:<mime>;base64,<...> URL or bare base64. Exactly one of file_base64 / file_url.'),
  file_url: z.string().max(2048).url().optional()
    .describe('An https URL of the file, downloaded by the backend and encoded for you (public hosts on port 443 only, no credentials in the URL; a request_media_upload file_url works once uploaded). Exactly one of file_base64 / file_url. Refused 422 on this member before anything is dispatched: attachment_url_invalid (not https, a port other than 443, credentials), attachment_url_host_forbidden (a private or reserved address), attachment_fetch_failed, attachments_too_large.'),
  file_name: z.string().min(1).max(255).optional()
    .describe('Display filename shown to the recipient. Derived from the URL path when omitted on the file_url arm.'),
  file_type: z.string().min(1).max(255).optional()
    .describe('MIME type. Read off the data: prefix or the fetched Content-Type when omitted.'),
  file_byte_size: z.number().int().min(1).optional()
    .describe('Advisory only: the backend measures the real size and sends that.'),
}).describe(
  'Exactly one of file_base64 / file_url per item. Decoded bytes across ALL attachments of one send '
  + 'may not exceed 35 MB, derived from the node\'s own 50 MB body limit and base64\'s 4/3 inflation; '
  + 'over it the send is refused with attachments_too_large before a browser dispatch is spent.',
);

// What the two download verbs return. They are pass-through reads: the
// controller sends item:null and puts the plugin body verbatim in `result`
// (LinkedinMessageService::downloadMessageAttachment / downloadSalesMessageAttachment
// -> node /download-attachment-by-url result). Nothing is persisted, so the
// message row is NOT echoed back.
const AttachmentPayload = z.object({
  data_url: z.string().describe('data:<mime>;base64,… . The whole payload, inline.'),
  content_type: z.string().describe('MIME type LinkedIn served the asset with.'),
  file_byte_size: z.number().describe('Decoded size in bytes.'),
}).passthrough();

// ─── One key, one send (product KNOWLEDGE §4.9a; gtm.service.linkedin d5982a5, 06a879a) ───
//
// The six send tools share what the key means, the person's two words and the
// rule of the answers, so they are written once here. Under a client_reference
// the key and its place (the thread the send names or the person resolves to,
// else the person; for a new group the attendee set) are ONE message, whatever
// its words say: a repeat is answered with what the first send came to and never
// goes out twice. Every refusal of a send tool names error.context.send_outcome
// (not_sent, in_flight, unknown, sent), the request's own 422 included, and
// activity_log_sid names the caller's own attempt only: another message's is
// blocking_activity_log_sid. check_linkedin_message_sent asks without sending.
// Round 5 (2026-10-05) put invitations, comments, posts and reposts under the
// same rule (linkedin_connection_requests, linkedin_posting) and named
// send_decisive_at on the message answers too.
const sendKey = (place: string) => z.string().max(255).nullable().optional()
  .describe(`Your key for this ONE message (max 255, byte for byte): one key per message, the same key on every repeat of it. The key and its place (${place}) are one message whatever it says, and a repeat never goes out twice: it answers 200 with the row the first send stored (result.idempotent_replay, result.content_differs when this request says something else) or 409 naming error.context.send_outcome (in_flight, unknown with retry_after and send_decisive_at, or sent; not_sent with blocking_activity_log_sid when another message holds the place). The same key at another place is another message. Without a key the same words to the same place count as a repeat for an hour after they went out. Stored on the row and searchable; check_linkedin_message_sent asks by it.`);

const CONFIRMED_NOT_SENT = z.string().length(18).startsWith('ln_al_').nullable().optional()
  .describe("A person's word that an earlier attempt of THIS message is not on LinkedIn: its activity_log_sid (ln_al_...), from the 409 or check_linkedin_message_sent, given only after someone looked at the conversation. Taken once the attempt can no longer land (before that: 409 send_outcome_unknown, waiting_for may_still_land, retry_after and send_decisive_at that moment): it settles that attempt not_sent and this request goes out. Moot when the attempt is no longer in doubt; another message's sid is 422 not_this_message.");

const CONFIRMED_SENT = z.string().length(18).startsWith('ln_al_').nullable().optional()
  .describe("A person's word that an earlier attempt of THIS message IS on LinkedIn: its activity_log_sid, as for confirmed_not_sent (never both). Taken at once; it settles the attempt sent and sends nothing: the answer is 409 concurrent_send_in_flight with send_outcome sent, or 200 with the row once it is stored. Another message's sid is 422 not_this_message; an attempt already proved not sent is 409 confirmed_sent_contradicts.");

/** The one sentence every send tool's description carries about sending once. */
const sendOnce = (place: string) =>
  `Sends once per client_reference and ${place}: a repeat is answered, never sent twice; on a 409 read error.context.send_outcome, never resend under a new key.`;

// ─── A reply spends no limit (research linkedin_messages.md § Replies spend no limit; gtm.service.linkedin 2b93e996,
// and b07439d0 since when what they wrote has no age: until 2026-12-26 it counted for 30 days) ───
//
// The three sends a reply goes out by take `reply_to_inbound`: the DM, the voice note
// and the Sales Navigator message. The platform honours the caller's word only where its
// own rows bear it out, and ignores it everywhere else, so the words below say when to
// set it and that a wrong one costs nothing. The other sends ignore the key: an InMail
// opens a thread of its own, a Recruiter InMail is metered per candidate, the start-*
// verbs open a thread nobody has written in, and a mass action answers nobody.
const replyToInbound = (namedBy: string, refresh: string) => z.boolean().nullable().optional()
  .describe(`Set true when this message answers a person who wrote in this conversation. The reply then spends no unit of the day's limit and goes out even when the day is spent. Honoured when all of this holds: the call names the conversation (${namedBy}), not the person; somebody other than this account has written there to this account, however long ago; the workspace is not on the free plan, whose messages and InMails a day are part of the plan (a plan that cannot be read counts as that); and the account sent fewer than 100 such replies today. Otherwise it is ignored, never an error: the message counts and can be refused as any other. result.limit_exempt says which it was. A refusal has no result: a 429 whose context.cause is held or daily_saturation says the flag was not honoured, because a reply it frees never gets those two. The check reads the stored conversation, so their message may not be stored yet: refresh the thread (${refresh}) and send the same request once more. Leave the flag out on a first message or a follow-up nobody answered. LinkedIn's own lock, the account's state and the seconds between two sends hold a reply like any message.`);

// The `result` of those three sends (LinkedinMessageController::sent). limit_exempt is
// there only when the call said reply_to_inbound: true.
const ReplySendResult = z.object({
  target_resolved_via: z.string().nullable()
    .describe('How the person was found when no URN was given: ledger, corpus or browser. Null when a URN was given and on a send into an existing conversation.'),
  idempotent_replay: z.boolean().optional()
    .describe('true: an earlier send of this message answers the call; nothing was sent now.'),
  content_differs: z.boolean().optional()
    .describe('On a replay: this call said something else than the message that went out.'),
  limit_exempt: z.boolean().optional()
    .describe("Only when the call set reply_to_inbound true. true: the reply spent no unit of the day's limit. false: the flag was not honoured and the message counted (the conversation was not named, nobody else has written there, the workspace is on the free plan or its plan could not be read, or the day's 100 such replies are used up). On a replay it says what the first send was. After a true, pacing.next_call_after is when the next reply can go and pacing.remaining_today is what is left for the messages that count."),
}).passthrough();

// check-sent's `result` (LinkedinMessageSentCheckResult::toResult; the S1 candidates,
// attempts of a build that kept no key, were removed on 2026-10-06): outcome and reason always;
// retry_after, activity_log_sid and send_decisive_at when known. Plain strings
// rather than z.enum: the values are the service's constants, and no PHP enum
// backs them for the enum-parity gate to pin.
const CheckSentResult = z.object({
  outcome: z.string()
    .describe('sent | not_sent | in_flight | unknown. Send the same request again only on not_sent; on in_flight or unknown ask again after retry_after.'),
  reason: z.string().nullable()
    .describe('Why. sent: null (item is the row), message_row_pending (it went out, its row comes later), caller_confirmed (a person said so; no row). not_sent: no_send_under_key, refused, not_in_thread, caller_confirmed. unknown: answer_lost, may_still_land, thread_unreadable, unexplained_message, unprovable.'),
  retry_after: z.string().optional()
    .describe('ISO 8601: for a send in doubt, when its thread is read next or the moment it can no longer land.'),
  activity_log_sid: z.string().optional()
    .describe("The attempt the answer is about (in flight, in doubt or landed): what confirmed_not_sent / confirmed_sent name on the send tools."),
  send_decisive_at: z.string().optional()
    .describe("ISO 8601: the moment a send in doubt can no longer land; a person's confirmed_not_sent is taken from then on."),
}).passthrough();

// Metrics window: required half-open [from, to), ≤ 90 days.
const Period = z.object({
  from: z.string().datetime().describe('ISO 8601 UTC start (inclusive).'),
  to: z.string().datetime().describe('ISO 8601 UTC end (exclusive); must be after from; window ≤ 90 days.'),
}).describe('Metrics time window.');

// Item projection: every field of LinkedinMessageDomain (research §Domain). One row
// shape across all channels (messenger_type / linkedin_type / type / automation are
// discriminator columns on the same row, not separate projections). Base scalar/JSON
// columns are always serialized; .passthrough() keeps forward-compat keys valid.
const LinkedinMessage = z.object({
  sid: z.string(),
  team_sid: z.string(),
  linkedin_account_sid: z.string(),
  linkedin_conversation_sid: z.string(),
  messenger_type: MessengerType,
  linkedin_type: LinkedinMessageLinkedinType,
  type: LinkedinMessageDirection,
  automation: LinkedinMessageAutomation,
  ln_member_id: z.string().nullable()
    .describe("The counterpart's member id, decoded from whichever LinkedIn id the thread carries. Null only on a thread with an organization (a Message Ads page names nobody)."),
  ln_id: z.string().nullable(),
  sn_id: z.string().nullable(),
  recruiter_id: z.string().nullable()
    .describe("The counterpart's LinkedIn Recruiter (talent) profile id, denormalized from the parent recruiter thread. Null off the recruiter surface."),
  nickname: z.string().nullable(),
  sender_ln_id: z.string().nullable()
    .describe('Who wrote THIS message, as a LinkedIn profile URN (max 128; 2026-09-24): how a group thread\'s members are told apart. Null on an organization sender and on rows synced before it was stored.'),
  sender_ln_member_id: z.string().nullable()
    .describe('The same sender as a member id (max 64). On a 1:1 inbound message it equals ln_member_id; on an outbound one it is the account\'s own member id.'),
  subject: z.string().nullable(),
  text: z.string(),
  client_reference: z.string().nullable(), // the caller's own key given at send time; null on synced rows
  // JSON array; default [] (never null). TWO shapes land in this column and the
  // row does not say which, so every key is optional:
  //   - synced rows carry the get-messages wire element VERBATIM (the sync
  //     handlers store `$el['attachments']` unmapped): { id, urn, name?,
  //     content_type, content_url, file_byte_size? }. A voice note that
  //     send_linkedin_voice_message stored has this shape without content_url,
  //     { id, urn, content_type: 'audio' } (since 2026-10-22; [] before).
  //   - rows inserted by our own send verbs keep the metadata of what was sent,
  //     never the bytes (AttachmentMaterializerService::storedProjection, research
  //     LinkedinMessageAttachmentValue): { file_name, file_type, file_byte_size }.
  //     Until 2026-10-16 this schema published { name, path, size } here, the
  //     request shape retired on 2026-08-13, which no row ever carried.
  // `urn` is the one to feed download_linkedin_message_attachment.
  attachments: z.array(z.object({
    id: z.string().optional(),
    urn: z.string().optional().describe('digitalmediaAsset URN; the attachment_urn the download tools take.'),
    name: z.string().optional(),
    content_type: z.string().optional(),
    content_url: z.string().optional(),
    file_byte_size: z.number().optional(),
    file_name: z.string().optional().describe('Rows our send verbs wrote: the file name as sent.'),
    file_type: z.string().optional().describe('Rows our send verbs wrote: the MIME type as sent.'),
  }).passthrough()),
  // JSON [ro]: emoji reactions aggregated per emoji, exactly as the get-messages /
  // get-conversations wire reports them (voyager reactionSummaries). NULL when never observed
  // on a reactions-carrying path; [] when observed with no reactions.
  // Each: { emoji, count, is_viewer_reacted, first_reacted_at (ISO 8601) }.
  reactions: z.array(z.object({
    emoji: z.string(),
    count: z.number(),
    is_viewer_reacted: z.boolean(),
    first_reacted_at: z.string().nullable(),
  }).passthrough()).nullable(),
  // RECALLED: withdrawn for every participant (voyager messageBodyRenderFormat
  // === RECALLED arrives with an emptied body). Written by our own
  // delete_linkedin_message_on_linkedin AND, since 2026-08-21, reconciled by
  // sync when ANYBODY recalls - one-way false → true, text emptied with it.
  // The row keeps its place in the thread: "withdrawn" is a fact to show.
  is_deleted: z.boolean(),
  // The message this one replies to (2026-10-22): the quote LinkedIn shows under a
  // reply, as the row keeps it. message_hash is the quoted message's LinkedIn id, the
  // one part LinkedIn vouches for; linkedin_message_sid our row of it when this account
  // holds it (null until the quoted message is stored, filled when it arrives);
  // sender_ln_id / sender_ln_member_id who the quote names as its author (null for a
  // page or a company); text and sent_at the quote as the replying client wrote it.
  // Null when the message is not a reply, and on rows stored before 2026-10-22 until a
  // re-read fills them. Regular messenger only: Sales Navigator and Recruiter rows
  // never carry one.
  reply_to: z.object({
    linkedin_message_sid: z.string().nullable().describe('Our row of the quoted message, when this account holds it; null until it is stored.'),
    message_hash: z.string().describe("The quoted message's LinkedIn id, the one part of the quote LinkedIn vouches for."),
    sender_ln_id: z.string().nullable(),
    sender_ln_member_id: z.string().nullable(),
    text: z.string().describe('The quoted words as the replying client wrote them; LinkedIn does not check them against the message.'),
    sent_at: z.string().nullable(),
  }).passthrough().nullable(),
  message_hash: z.string(),
  sent_at: z.string(),
  custom_content: z.record(z.unknown()).nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  deleted_at: z.string().nullable(),
}).passthrough();

// Counts: concrete shape per research §search Counts. passthrough for forward-compat.
const LinkedinMessageCounts = z.object({
  total_count: z.number(),
  inbox_count: z.number(),
  outbox_count: z.number(),
  message_count: z.number(),
  inmail_count: z.number(),
  connection_note_count: z.number(),
  with_attachments_count: z.number(),
  groups: z.record(z.unknown()), // dynamic breakdown, object even when empty
}).passthrough();

// Top-level `refresh` block the get-my-latest paths append (AppendsLatestRefresh).
// performed=false on cursor-continuation pages (the §5.8 LinkedIn-side refresh runs
// only on the first page, where cursor is null); stop_reason is null then, a string when performed.
const LatestRefresh = z.object({
  performed: z.boolean(),
  pages_fetched: z.number(),
  items_seen: z.number(),
  items_upserted: z.number(),
  stop_reason: z.string().nullable(),
});

// Period-bound metrics (declared in research §metrics). All three always present, nullable
// (NULL when no qualifying rows). Kept as plain numbers because averages may be fractional.
const LinkedinMessageMetrics = z.object({
  reply_rate_pct: z.number().nullable(),
  avg_time_to_reply_seconds: z.number().nullable(),
  avg_thread_depth: z.number().nullable(),
}).passthrough();

const LinkedinMessageIncludeEnum = z.enum(['linkedin_conversation', 'linkedin_account']);
const LinkedinMessageSortableFieldEnum = z.enum(['sent_at', 'created_at', 'updated_at']);
const LinkedinMessageGroupableFields = z.enum([
  'linkedin_account_sid',
  'linkedin_conversation_sid',
  'type',
  'linkedin_type',
  'automation',
  'messenger_type',
]).describe('Field to group metrics by. One field per request.');

const LinkedinMessageFilter = z.object({
  sid: filterOp(z.string(), ['eq', 'in']),
  linkedin_account_sid: filterOp(z.string(), ['eq', 'in']),
  linkedin_conversation_sid: filterOp(z.string(), ['eq', 'in']),
  messenger_type: filterOp(MessengerType, ['eq', 'in']),
  linkedin_type: filterOp(LinkedinMessageLinkedinType, ['eq', 'ne', 'in', 'nin']),
  type: filterOp(LinkedinMessageDirection, ['eq', 'in']),
  automation: filterOp(LinkedinMessageAutomation, ['eq', 'ne', 'in', 'nin']),
  ln_id: filterOp(z.string(), ['eq', 'ne', 'in', 'nin', 'is_null']),
  ln_member_id: filterOp(z.string(), ['eq', 'ne', 'in', 'nin']),
  sn_id: filterOp(z.string(), ['eq', 'ne', 'in', 'nin', 'is_null']),
  recruiter_id: filterOp(z.string(), ['eq', 'ne', 'in', 'nin', 'is_null']),
  recruiter_contract_id: filterOp(z.string(), ['eq', 'ne', 'in', 'nin', 'is_null'])
    .describe('The Recruiter contract the thread was synced or sent under (a seat holder with several contracts switches with select_recruiter_contract; each contract is its own inbox). Null off the recruiter surface and on rows synced before 2026-09-19.'),
  nickname: filterOp(z.string(), ['eq', 'in', 'is_null']),
  message_hash: filterOp(z.string(), ['eq', 'in']),
  is_deleted: filterOp(z.boolean(), ['eq'])
    .describe('Deleted for everyone on LinkedIn (a recall, the counterpart\'s or the account\'s own): the row stays with its text emptied. Each one is told once as linkedin-messages.deleted.'),
  client_reference: filterOp(z.string(), ['eq', 'ne', 'in', 'nin', 'is_null']).describe("The caller's own key given at send time. The way to ask whether a send landed before repeating it: search by the key you sent."),
  subject: filterOp(z.string(), ['eq', 'in', 'is_null']).optional()
    .describe('The InMail subject, exact match; is_null:false = every message that carried one. For a text search use q.'),
  q: z.string().max(128).describe('A LIKE (substring, case-insensitive) over message text + InMail subject. Message text only: it does not search contact names.'),
  sent_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt']),
  created_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt']),
  updated_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt']),
  deleted_at: filterOp(z.string(), ['is_null', 'gte', 'lte']),
}).partial();

// METRICS takes ONE axis, and that narrowness is the contract rather than an
// oversight. LinkedinMessageService::metrics() builds no LinkedinMessageFilter:
// it reads filter.linkedin_account_sid off the input, bounds sent_at by the
// period and aggregates. Any other axis offered here would be accepted and then
// dropped by the aggregation, so the agent would read unfiltered numbers as the
// answer to a filtered question and have no way to tell. Slice the other
// dimensions with search instead.
const LinkedinMessageMetricsFilter = LinkedinMessageFilter
  .pick({ linkedin_account_sid: true });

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
  entity: 'linkedin_messages',
  mount: 'linkedin.messaging',
} as const;

// The person of a new thread, by any identifier (2026-11-12): whatever is given
// resolves on the backend to the URN the send dispatches on.
const newThreadPerson = {
  ln_id: z.string().max(128).nullable().optional().describe('Regular-profile URN (ACoAA…) for a new thread.'),
  sn_id: z.string().max(128).nullable().optional().describe('Sales Navigator URN (ACwAA…); interchangeable with ln_id.'),
  recruiter_id: z.string().max(128).nullable().optional().describe('Recruiter (talent) id (AEMAA…): names the member it decodes to.'),
  ln_member_id: z.string().max(64).nullable().optional().describe('The member number: the digits, or urn:li:member:<n>.'),
  public_identifier: z.string().max(2048).nullable().optional().describe("A vanity slug, any profile link or any id, read by its shape. Whatever names the person resolves server-side to the URN the send dispatches on: your team's own rows, then the stored corpus, then ONE lite profile read on the sender (it spends self_account_sync, never the send's bucket; keyed by your client_reference and the person, so one reference serves many people). result.target_resolved_via says which: \"ledger\", \"corpus\", \"browser\", or null when a URN was given. A slug LinkedIn does not know is 422 public_identifier_unresolved."),
};

export const linkedinMessagesTools: ToolDefinition[] = [
  {
    ...base,
    name: 'search_linkedin_messages',
    description:
      'List LinkedIn messages (basic DM + Sales Navigator + InMail) with operator-object filters (account, conversation, channel, direction, contact ids, date ranges) and filter.q, a LIKE (substring) over body + subject (message text, not contact names). Supports include[], sort, cursor pagination. page_size:0 for count-only. To read a single message, filter by {sid:{eq:"ln_ms_…"}}.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/search' },
    operation: 'search',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    inputSchema: McpSearchRequestSchema(LinkedinMessageFilter, LinkedinMessageIncludeEnum, LinkedinMessageSortableFieldEnum, 200),
    outputSchema: McpSearchResponse(LinkedinMessage),
    annotations: { title: 'Search LinkedIn messages', ...RO },
  },
  {
    ...base,
    name: 'get_linkedin_messages_metrics',
    description:
      'Period-bound message aggregates for one account (reply_rate_pct, avg_time_to_reply_seconds, avg_thread_depth) with an optional group_by axis. Requires period {from,to} (≤ 90 days) and filter.linkedin_account_sid - that is the ONLY filter axis the aggregation applies, unlike search. Returns the counts block alongside.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/metrics' },
    operation: 'metrics',
    envelope: 'metrics',
    availability: 'ga',
    dangerous: false,
    inputSchema: z.object({
      filter: LinkedinMessageMetricsFilter.describe('Row scope; linkedin_account_sid is REQUIRED (422 without it).'),
      period: Period,
      group_by: LinkedinMessageGroupableFields.optional().describe('Optional single split axis.'),
      ...usageMetaField,
    }),
    outputSchema: McpMetricsResponse(LinkedinMessageMetrics),
    annotations: { title: 'Get LinkedIn messages metrics', ...RO },
  },
  {
    ...base,
    name: 'get_my_latest_linkedin_messages',
    description:
      'Always-fresh head read of ONE basic-messenger thread (§5.8 refresh of that conversation from LinkedIn, then the last N messages, sent_at DESC). Never stale: it 429s with bucket_saturated / sync_in_progress. Use before drafting a reply; use search_linkedin_messages for stored history. Runs through the account\'s browser: a stopped or idle one is cold-started first (about 50 s, or 503 browser_starting), which also releases that account\'s overdue syncs.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/get-my-latest' },
    operation: 'action',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_conversation_sid: CONVERSATION_SID.describe("REQUIRED; must be a messenger_type='linkedin' thread."),
      page_size: z.number().int().min(1).max(100).optional().describe('N returned, 1..100, default 50.'),
      cursor: z.string().nullable().optional().describe('Opaque; pagination over the refreshed tail.'),
      ...usageMetaField,
    }),
    outputSchema: McpSearchResponse(LinkedinMessage, undefined, LinkedinMessageCounts).extend({ refresh: LatestRefresh }),
    annotations: { title: 'Get my latest LinkedIn messages', ...LIVE_READ },
  },
  {
    ...base,
    name: 'get_my_latest_linkedin_messages_sales_nav',
    description:
      "Sales Navigator variant of get_my_latest_linkedin_messages: always-fresh head read of ONE SN thread's messages (§5.8 refresh-then-return). Requires a messenger_type='sales_navigator' conversation; same hard-429 guards. Runs through the account's browser: a stopped or idle one is cold-started first (about 50 s, or 503 browser_starting), which also releases that account's overdue syncs.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/get-my-latest-sales-nav' },
    operation: 'action',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_conversation_sid: CONVERSATION_SID.describe("REQUIRED; must be a messenger_type='sales_navigator' thread."),
      page_size: z.number().int().min(1).max(100).optional().describe('N returned, 1..100, default 50.'),
      cursor: z.string().nullable().optional().describe('Opaque; pagination over the refreshed tail.'),
      ...usageMetaField,
    }),
    outputSchema: McpSearchResponse(LinkedinMessage, undefined, LinkedinMessageCounts).extend({ refresh: LatestRefresh }),
    annotations: { title: 'Get my latest Sales Navigator messages', ...LIVE_READ },
  },
  {
    ...base,
    mount: 'linkedin.recruiter',
    name: 'get_my_latest_linkedin_messages_recruiter',
    description:
      "LinkedIn Recruiter variant of get_my_latest_linkedin_messages: always-fresh head read of ONE recruiter thread's messages (§5.8 refresh-then-return over the talent wire, dispatched with the account's seat). Requires a messenger_type='recruiter' conversation (a 422 messenger_type_mismatch names the right tool otherwise) and a Recruiter seat with its stamped seat number; same hard-429 guards. Rows: linkedin_type='inmail', type outbox for the seat's own messages and inbox for the candidate's. Runs through the account's browser: a stopped or idle one is cold-started first (about 50 s, or 503 browser_starting), which also releases that account's overdue syncs.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/get-my-latest-recruiter' },
    operation: 'action',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_conversation_sid: CONVERSATION_SID.describe("REQUIRED; must be a messenger_type='recruiter' thread."),
      page_size: z.number().int().min(1).max(100).optional().describe('N returned, 1..100, default 50.'),
      cursor: z.string().nullable().optional().describe('Opaque; pagination over the refreshed tail.'),
      ...usageMetaField,
    }),
    outputSchema: McpSearchResponse(LinkedinMessage, undefined, LinkedinMessageCounts).extend({ refresh: LatestRefresh }),
    annotations: { title: 'Get my latest Recruiter messages', ...LIVE_READ },
  },
  {
    ...base,
    name: 'send_linkedin_message',
    description:
      'Send a LinkedIn DM. Reply to a member or company thread via linkedin_conversation_sid, or open one to a 1st-degree connection via ln_id / sn_id or public_identifier (slug or /in/ URL). Answering a person who has ever written in the thread: name the thread, set reply_to_inbound true, and the reply spends no daily limit (result.limit_exempt); elsewhere the flag is ignored and the message counts. With the flag, a 429 held or daily_saturation means ignored: refresh the thread (get_my_latest_linkedin_messages), send once more. Quote via reply_to_linkedin_message_sid. Guards: daily cap, 8000 chars, block guard (422 target_blocked), connection, attachments. A row only on success. '
      + sendOnce('place (the thread, else the person)')
      + ' When NOT: InMail to a non-connection → send_linkedin_inmail; voice → send_linkedin_voice_message; Sales Navigator → send_linkedin_sales_nav_message.',
    toolClass: 'complex',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/send' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'send_messages',
    sentCheck: { tool: 'check_linkedin_message_sent' },
    massAction: false,
    stepEligible: true,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_account_sid: ACCOUNT_SID,
      linkedin_conversation_sid: CONVERSATION_SID.nullable().optional().describe("Existing basic-messenger thread; provide this OR a profile URN. Our sid only: a raw LinkedIn 2-…== thread id is NOT accepted here, resolve it first with search_linkedin_conversations filter.conversation_hash.eq."),
      ...newThreadPerson,
      text: z.string().min(1).max(8000).describe('Message body; 1..8000 chars. Sent verbatim: the platform renders no merge fields, a {{first_name}} goes out as those braces.'),
      attachments: z.array(Attachment).optional().describe('Exactly one of file_base64 / file_url per item; 35 MB decoded total per send. An item whose file_type is video/* is delivered as a playable video in the thread; any other type arrives as a generic file attachment.'),
      reply_to_linkedin_message_sid: MESSAGE_SID.nullable().optional()
        .describe("Quote one message of the thread under this one, as LinkedIn's own Reply does: our sid of the quoted message (the rows of get_my_latest_linkedin_messages and search_linkedin_messages carry it). The quote (its author and words) is filled from the stored row, never from you. It may stand alone: the quoted message names the thread, so linkedin_conversation_sid can be omitted; given both, they must name the same thread (422 reply_target_other_thread). Refused for a message deleted for everyone (422 reply_target_deleted), for LinkedIn's own notice or a row without a LinkedIn message id (422 reply_target_not_quotable), for a message a page or a company wrote (422 reply_target_sender_unknown), and next to ln_id / sn_id / public_identifier. The sent row carries the quote in reply_to. Regular messenger only."),
      reply_to_inbound: replyToInbound('linkedin_conversation_sid, or reply_to_linkedin_message_sid, which names the conversation of the message it quotes', 'get_my_latest_linkedin_messages'),
      stop_if_replied_after: z.string().datetime().nullable().optional()
        .describe('ISO 8601 UTC moment. When given, the thread is read from LinkedIn before the send and the send is refused with 409 replied if the person wrote after this moment (context.linkedin_message_sid names their message: read it before you send again); 409 reply_check_unavailable when that read fails, nothing sent, retry after retry_after. Omit or null to send regardless.'),
      client_reference: sendKey('the thread, else the person'),
      confirmed_not_sent: CONFIRMED_NOT_SENT,
      confirmed_sent: CONFIRMED_SENT,
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinMessage, ReplySendResult),
    annotations: { title: 'Send LinkedIn message', ...DANGER },
  },
  {
    ...base,
    name: 'send_linkedin_voice_message',
    description:
      'Send one voice note on the basic LinkedIn messenger (outward action). audio arrives as a https:// url or base64 (any common format) and is normalized server-side to AAC/m4a, hard-capped at 60 s. Same guard chain as send_linkedin_message plus audio validation. Fire-on-success: a row is inserted only on terminal success; no text body. '
      + sendOnce('place (the thread, else the person)')
      + ' A keyed repeat is answered before its audio is read. Answering a person who has ever written in the named thread: reply_to_inbound true spends no daily limit; elsewhere it is ignored and the message counts. With it, a 429 held or daily_saturation means ignored: refresh the thread (get_my_latest_linkedin_messages), send once more. When NOT: text DM → send_linkedin_message; SN threads → send_linkedin_sales_nav_message; audio longer than 60 s is rejected, so trim client-side first.',
    toolClass: 'complex',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/send-voice' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'send_messages',
    sentCheck: { tool: 'check_linkedin_message_sent' },
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_account_sid: ACCOUNT_SID,
      linkedin_conversation_sid: CONVERSATION_SID.nullable().optional().describe("Existing basic-messenger thread; provide this OR a profile URN."),
      ...newThreadPerson,
      audio: z.object({
        url: z.string().optional().describe('An https URL of the audio file, downloaded by the backend (public hosts on port 443 only, no credentials in the URL, up to 32 MB before normalization). Refused 422 before anything is dispatched: audio_url_invalid (not https, a port other than 443, credentials), audio_url_host_forbidden (a private or reserved address), audio_fetch_failed, audio_too_large.'),
        base64: z.string().optional().describe('Inline payload (~15 MB cap pre-normalization).'),
      }).describe('Exactly one of url / base64; normalized server-side to AAC/m4a ≤ 60 s.'),
      reply_to_inbound: replyToInbound('linkedin_conversation_sid', 'get_my_latest_linkedin_messages'),
      client_reference: sendKey('the thread, else the person'),
      confirmed_not_sent: CONFIRMED_NOT_SENT,
      confirmed_sent: CONFIRMED_SENT,
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinMessage, ReplySendResult),
    annotations: { title: 'Send LinkedIn voice message', ...DANGER },
  },
  {
    ...base,
    name: 'send_linkedin_inmail',
    description:
      'Send one premium InMail to a person. Person-addressed only via ln_id / sn_id, subject required (≤ 200), body ≤ 1900. '
      + sendOnce('person')
      + ' Routed by has_sn: with a Sales Navigator seat it goes out through SN (SN thread, reply in the SN inbox) and spends inmail_credits; without one through linkedin.com, spending premium_inmail_credits. No fallback. Guards: send_inmails daily cap, Premium guard; no stored-balance check, LinkedIn alone decides. Fire-on-success. A spent pool is 422 no_inmail_credits; at 0 credits an InMail still goes out free to an Open Profile member, inside LinkedIn\'s unpublished allowance. Any other InMail refusal is 409 linkedin_refused, LinkedIn\'s reason in context.linkedin_code. Neither is a block of the target. When NOT: 1st-degree connection → send_linkedin_message (free); no Premium → 422; SN thread continuation → send_linkedin_sales_nav_message.',
    toolClass: 'complex',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/send-inmail' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'send_inmails',
    sentCheck: { tool: 'check_linkedin_message_sent' },
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_account_sid: ACCOUNT_SID,
      ...newThreadPerson,
      subject: z.string().min(1).max(200).describe('REQUIRED InMail subject; 1..200 chars.'),
      text: z.string().min(1).max(1900).describe('InMail body; 1..1900 chars. Sent verbatim: the platform renders no merge fields, a {{first_name}} goes out as those braces.'),
      attachments: z.array(Attachment).optional().describe('Exactly one of file_base64 / file_url per item; 35 MB decoded total per send. An item whose file_type is video/* is delivered as a playable video in the thread; any other type arrives as a generic file attachment.'),
      stop_if_replied_after: z.string().datetime().nullable().optional()
        .describe('ISO 8601 UTC moment. When given, the thread is read from LinkedIn before the send and the send is refused with 409 replied if the person wrote after this moment (context.linkedin_message_sid names their message: read it before you send again); 409 reply_check_unavailable when that read fails, nothing sent, retry after retry_after. Omit or null to send regardless.'),
      client_reference: sendKey('the thread, else the person'),
      confirmed_not_sent: CONFIRMED_NOT_SENT,
      confirmed_sent: CONFIRMED_SENT,
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinMessage),
    annotations: { title: 'Send LinkedIn InMail', ...DANGER },
  },
  {
    ...base,
    name: 'send_linkedin_sales_nav_message',
    description:
      'Send one Sales Navigator message: continue an SN thread (linkedin_conversation_sid) or open one (ln_id / sn_id). Answering a person who has ever written in the named thread: reply_to_inbound true spends no daily limit (result.limit_exempt); elsewhere it is ignored and the message counts. With it, a 429 held or daily_saturation means ignored: refresh the thread (get_my_latest_linkedin_messages_sales_nav), send once more. Guards: daily cap, SN seat, surface; a NEW thread outside the network is an InMail: 422 no_inmail_credits at 0 credits, other refusals 409 linkedin_refused. '
      + sendOnce('place')
      + ' A stale SN session is re-armed and retried once, then 409 sales_session_stale (check_linkedin_account_premium_subscription with checks ["sales_nav"], retry). No SN seat: 422 sales_nav_required. When NOT: basic thread → send_linkedin_message; cold InMail → send_linkedin_inmail.',
    toolClass: 'complex',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/send-sales-nav' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'send_inmails',
    sentCheck: { tool: 'check_linkedin_message_sent' },
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_account_sid: ACCOUNT_SID,
      linkedin_conversation_sid: CONVERSATION_SID.nullable().optional().describe("Existing SN thread (messenger_type='sales_navigator'); provide this OR a profile URN."),
      ...newThreadPerson,
      text: z.string().min(1).max(8000).describe('Message body; 1..8000 chars. Sent verbatim: the platform renders no merge fields, a {{first_name}} goes out as those braces.'),
      attachments: z.array(Attachment).optional().describe('Exactly one of file_base64 / file_url per item; 35 MB decoded total per send.'),
      reply_to_inbound: replyToInbound('linkedin_conversation_sid', 'get_my_latest_linkedin_messages_sales_nav'),
      client_reference: sendKey('the thread, else the person'),
      confirmed_not_sent: CONFIRMED_NOT_SENT,
      confirmed_sent: CONFIRMED_SENT,
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinMessage, ReplySendResult),
    annotations: { title: 'Send Sales Navigator message', ...DANGER },
  },
  {
    ...base,
    mount: 'linkedin.recruiter',
    name: 'send_linkedin_recruiter_message',
    description:
      "Send one LinkedIn Recruiter InMail (outward action): open a NEW thread via a recipient (recruiter_id AEMAA…, ln_id, sn_id, public_identifier or ln_member_id), or reply INTO one via linkedin_conversation_sid. Guards, in order: Recruiter seat (422 recruiter_required); live Recruiter session (409 recruiter_reauth_required, the 30-day sign-in, or recruiter_acknowledgement_required, LinkedIn's contract page: only the seat holder lifts either, in the account's browser; tell the user, do not retry); stamped seat on a reply (422 recruiter_seat_unresolvable); one InMail per candidate per 24 h (429 recruiter_inmail_cooldown, cooldown_ends_at; a reply ends it early: refresh with get_my_latest_linkedin_messages_recruiter, else wait). Spends send_inmails and an InMail credit. "
      + sendOnce('place')
      + ' When NOT: basic threads → send_linkedin_message; SN → send_linkedin_sales_nav_message.',
    toolClass: 'complex',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/send-recruiter' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'send_inmails',
    sentCheck: { tool: 'check_linkedin_message_sent' },
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_account_sid: ACCOUNT_SID,
      linkedin_conversation_sid: CONVERSATION_SID.nullable().optional().describe("Existing recruiter thread (messenger_type='recruiter'); provide this OR a recipient. A reply dispatches with the thread's own counterpart as the recipient."),
      recruiter_id: z.string().max(64).nullable().optional().describe('The recipient\'s Recruiter (talent) profile id (AEMAA…), from a recruiter thread\'s recruiter_id or participants[].recruiter_id. New-thread mode.'),
      ln_id: z.string().max(128).nullable().optional().describe('A regular-profile URN (ACoAA…) for a new thread; the wire resolves it too.'),
      sn_id: z.string().max(64).nullable().optional().describe('A Sales Navigator URN (ACwAA…) for a new thread; the wire resolves it too.'),
      // Since 2026-11-12 a slug or a member number too: resolved to the profile URN on the sending account first.
      public_identifier: newThreadPerson.public_identifier,
      ln_member_id: newThreadPerson.ln_member_id,
      subject: z.string().min(1).max(200).describe('InMail subject; 1..200 chars, required on both wires.'),
      text: z.string().min(1).max(1900).describe('InMail body; 1..1900 chars, \\n line breaks. Sent verbatim: the platform renders no merge fields, a {{first_name}} goes out as those braces.'),
      inmail_intent: z.enum(['HIRE_FOR_OWN_COMPANY', 'HIRE_FOR_CLIENT']).optional().describe('New threads only. Use HIRE_FOR_OWN_COMPANY for your team or HIRE_FOR_CLIENT for a client. Omit to infer from the active Recruiter contract. Replies reject this field.'),
      attributes: z.array(z.object({
        start: z.number().int().min(0).describe('Offset into text in UTF-16 code units (JS String offsets).'),
        length: z.number().int().min(1).describe('Run length in UTF-16 code units; start + length must fit inside text.'),
        kind: z.record(z.unknown()).describe('The formatting, an object with exactly one key: {"bold":{}}, {"italic":{}}, {"listItem":{}}, {"list":{"ordered":false}}, {"hyperlink":{"url":"https://..."}}.'),
      })).max(200).optional().describe('Rich-text runs over text. NEW THREAD ONLY: a reply with attributes is refused 422 attributes_not_supported_in_thread.'),
      client_reference: sendKey('the thread, else the person'),
      confirmed_not_sent: CONFIRMED_NOT_SENT,
      confirmed_sent: CONFIRMED_SENT,
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinMessage),
    annotations: { title: 'Send Recruiter InMail', ...DANGER },
  },
  {
    ...base,
    name: 'react_linkedin_message',
    description:
      'Add or remove an emoji reaction on one stored message on LinkedIn (outward action). Pass the message sid + a reaction_type; the reaction is dispatched to LinkedIn and mirrored onto the stored row. Set remove:true to take YOUR reaction back (pass the same reaction_type you reacted with). Basic messenger only: an SN message or a non-2-… message_hash is refused before dispatch. Spends the messaging_general bucket.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/{sid}/react', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'messaging_general',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      reaction_type: z.string().min(1).max(32).describe('Single emoji or LinkedIn reaction identifier.'),
      remove: z.boolean().nullable().optional()
        .describe('true = unreact (drives the unreact-on-message verb) with the SAME reaction_type. Default false = react.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinMessage),
    annotations: { title: 'React to message', ...DANGER },
  },
  {
    ...base,
    name: 'delete_linkedin_message_on_linkedin',
    description:
      'Recall one of OUR OWN sent messages: it disappears for EVERY participant, not just for us. Addressed by the message sid, like react_linkedin_message. Irreversible - a wrong sid destroys a real conversation, so confirm the message first. LinkedIn allows a recall only WITHIN AN HOUR of sending; past that it refuses, so an older message comes back as 409 message_too_old_to_recall with nothing dispatched and no limit spent. The stored row is NOT removed: it stays in the thread marked is_deleted with an emptied body, which is what LinkedIn serves afterwards, so the operator still sees that something was withdrawn. Basic messenger only; an SN message, a non-2-\u2026 message_hash, or a row already marked is_deleted is refused before dispatch. Recallability is otherwise not pre-validated, so \'not yours\' arrives as a wire error. Spends messaging_general, the reaction verbs\' bucket.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/{sid}/delete-on-linkedin', sidParam: 'sid' },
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
    outputSchema: McpActionResponse(LinkedinMessage),
    annotations: { title: 'Recall message on LinkedIn', ...DANGER },
  },
  {
    ...base,
    name: 'edit_linkedin_message_on_linkedin',
    mount: 'linkedin.message-actions',
    description: 'Replace the plain text of a sent basic LinkedIn message. Pass its message sid and the full replacement text. The edited text is visible to the conversation participants.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/{sid}/edit-on-linkedin', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'messaging_general',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      text: z.string().min(1).max(8000),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinMessage),
    annotations: { title: 'Edit message on LinkedIn', ...DANGER },
  },
  {
    ...base,
    name: 'download_linkedin_message_attachment',
    description:
      'Download one inbound attachment of a basic-messenger message, returned inline as a base64 data_url (nothing is persisted, no row changes). This verb is addressed by RAW LinkedIn ids, not by our message sid, so assemble it from a message row you already hold (search_linkedin_messages): linkedin_account_sid = that row\'s linkedin_account_sid; message_id = that row\'s message_hash (must be the 2-… form); attachment_urn = attachments[i].urn on the same row. profile_id is the ACTING account\'s own LinkedIn URN: read ln_id off that linkedin_account_sid via search_linkedin_accounts, NOT the other party\'s URN. 120 s budget, up to ~50 MB; spends the messaging_general bucket.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/download-attachment' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'messaging_general',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_account_sid: ACCOUNT_SID.describe('Mailbox owner that received the message: the message row\'s linkedin_account_sid.'),
      profile_id: z.string().max(128).describe("The acting account's OWN profile URN (ln_id of linkedin_account_sid from search_linkedin_accounts), not the sender's."),
      message_id: z.string().max(255).describe('Raw LinkedIn MessageId: the message row\'s message_hash (2-… form; the conversation id is decoded from it).'),
      attachment_urn: z.string().max(512).describe('Which attachment of that message: attachments[i].urn on the stored row (urn:li:digitalmediaAsset:…).'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), AttachmentPayload),
    annotations: { title: 'Download message attachment', ...RO },
  },
  {
    ...base,
    name: 'download_linkedin_sales_nav_message_attachment',
    description:
      "Sales Navigator variant of download_linkedin_message_attachment: one inbound attachment of an SN message, inline as a base64 data_url. Same raw-id addressing, one field fewer (the SN wire verb takes no profile_id): linkedin_account_sid must be an account with Sales Navigator, message_id is the message row's message_hash, attachment_urn is attachments[i].urn on that row. The row must be messenger_type='sales_navigator' (an account without SN is refused before dispatch). Same 120 s budget and messaging_general bucket.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/download-sales-nav-attachment' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'messaging_general',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_account_sid: ACCOUNT_SID.describe("Mailbox owner (Sales Navigator required): the SN message row's linkedin_account_sid."),
      message_id: z.string().max(255).describe("Raw LinkedIn MessageId: the message row's message_hash."),
      attachment_urn: z.string().max(512).describe('Which attachment of that message: attachments[i].urn on the stored row (urn:li:digitalmediaAsset:…).'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), AttachmentPayload),
    annotations: { title: 'Download Sales Navigator attachment', ...RO },
  },
  {
    ...base,
    name: 'start_linkedin_company_conversation',
    description:
      'Send an opening text message to a LinkedIn company page from a member account. The page must accept messages and offer the chosen topic. Continue the conversation with send_linkedin_message using item.linkedin_conversation_sid from the response. '
      + sendOnce('company page'),
    toolClass: 'complex',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/start-company' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'send_messages',
    sentCheck: { tool: 'check_linkedin_message_sent' },
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_account_sid: ACCOUNT_SID,
      company_ln_id: z.string().min(1).max(2048).describe('Company page ID, company URN, or a company URL or slug whose ID is known.'),
      topic_id: z.string().regex(/^[0-9]+$/).optional().describe('Topic offered by the page. Omit for Other (7). Examples include Service request (1), Request a demo (2), Support (3), and Careers (6).'),
      text: z.string().min(1).max(8000).describe('Opening message text.'),
      client_reference: sendKey('the company page'),
      confirmed_not_sent: CONFIRMED_NOT_SENT,
      confirmed_sent: CONFIRMED_SENT,
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinMessage),
    annotations: { title: 'Start a company conversation', ...DANGER },
  },
  {
    ...base,
    name: 'start_linkedin_group_member_conversation',
    mount: 'linkedin.groups',
    description:
      'Send one private opening message to a member of a shared LinkedIn group. Pass group_ln_id and identify one person, preferably with ln_id from get_linkedin_group_members (profile_id). LinkedIn decides if the member can receive a message request. This uses the regular message budget and spends no InMail credit. Continue with send_linkedin_message using item.linkedin_conversation_sid on the messaging mount. '
      + sendOnce('recipient'),
    toolClass: 'complex',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/start-group-member' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'send_messages',
    sentCheck: { tool: 'check_linkedin_message_sent' },
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_account_sid: ACCOUNT_SID,
      group_ln_id: z.string().regex(/^[0-9]+$/).max(64).describe('Numeric ID of the group both members belong to, as a string.'),
      ...newThreadPerson,
      // Laravel counts Unicode code points. Zod's string.max counts UTF-16 units.
      text: z.string().min(1).regex(/\S/).refine(text => Array.from(text).length <= 8000, 'Maximum 8000 characters.')
        .describe('Opening message text, 1 to 8000 characters.'),
      client_reference: sendKey('the recipient'),
      confirmed_not_sent: CONFIRMED_NOT_SENT,
      confirmed_sent: CONFIRMED_SENT,
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinMessage),
    annotations: { title: 'Message a member of a shared LinkedIn group', ...DANGER },
  },
  {
    ...base,
    name: 'start_linkedin_group_conversation',
    description:
      'Start a new multi-attendee (group) chat on the basic messenger and send an opening message (outward action). Provide the executor account, 2..20 attendee URNs and the opening body (1..8000 chars, optional attachments, optional conversation_title to name the group); mints the group thread and dispatches the first message. Spends the send_messages bucket. '
      + sendOnce('attendee set')
      + ' A group has no place check_linkedin_message_sent takes: ask it by the key alone or by activity_log_sid.',
    toolClass: 'complex',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/start-group' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'send_messages',
    sentCheck: { tool: 'check_linkedin_message_sent' },
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_account_sid: ACCOUNT_SID,
      attendees: z.array(z.object({
        ln_id: z.string().max(128).nullable().optional().describe('Regular-profile URN.'),
        sn_id: z.string().max(128).nullable().optional().describe('Sales Navigator URN; interchangeable with ln_id.'),
        recruiter_id: z.string().max(128).nullable().optional().describe('Recruiter (talent) id (AEMAA…).'),
        ln_member_id: z.string().max(64).nullable().optional().describe('The member number: the digits, or urn:li:member:<n>.'),
        public_identifier: z.string().max(2048).nullable().optional().describe('Vanity slug, or any profile link or id.'),
      })).min(2).max(20).describe('2..20 other participants, each by any identifier (at least one key). Whatever is given resolves to the URN the wire takes; result.targets_resolved_via lists how, in this order.'),
      text: z.string().min(1).max(8000).describe('Opening message; 1..8000 chars. Sent verbatim: the platform renders no merge fields, a {{first_name}} goes out as those braces.'),
      conversation_title: z.string().max(100).nullable().optional()
        .describe('Optional group name, max 100 chars; omitted leaves the thread unnamed.'),
      attachments: z.array(Attachment).optional().describe('Exactly one of file_base64 / file_url per item; 35 MB decoded total per send.'),
      client_reference: sendKey('the attendee set'),
      confirmed_not_sent: CONFIRMED_NOT_SENT,
      confirmed_sent: CONFIRMED_SENT,
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinMessage),
    annotations: { title: 'Start group conversation', ...DANGER },
  },
  // check-sent (2026-10-05; product KNOWLEDGE §4.9a): what a send came to, asked
  // without sending. It sends nothing, but a send in doubt has its thread read in
  // the request when the last look is old enough (through the account's browser,
  // on its self_account_sync budget), so it is a live read, not readOnlyHint. It
  // carries no pacedBucket on purpose: a look the budget or a running sync holds
  // back reads nothing and the call still answers (unknown, with retry_after),
  // never 429, so the pacing contract would promise the wrong thing.
  {
    ...base,
    name: 'check_linkedin_message_sent',
    description:
      'Ask what a LinkedIn message send came to, without sending: by the client_reference it went out under (optionally at one place: linkedin_conversation_sid, ln_member_id or profile_urn), or by the activity_log_sid a 409 named. result.outcome: sent (item is the message, or null with reason message_row_pending or caller_confirmed), in_flight, unknown (the thread has not shown it yet; retry_after, send_decisive_at), or not_sent (no_send_under_key, refused, not_in_thread, caller_confirmed). Send the same request again only on not_sent, under the same key. result.activity_log_sid is the attempt a person\'s word names (confirmed_not_sent / confirmed_sent on the send tools). A send in doubt has its thread read now when a look is due, so a call can be slow. A key sent to several places is 422 place_required, a place in another form than the sends recorded 422 place_unmatched (context.places). Invitations: check_linkedin_connection_request_sent; comments, posts, reposts: check_linkedin_posting_sent.',
    toolClass: 'complex',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-messages/check-sent' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_account_sid: ACCOUNT_SID.describe('The account that sent (ln_ac_…). A key is looked up on this account only.'),
      client_reference: z.string().min(1).max(255).nullable().optional()
        .describe('The key the send went out under, byte for byte. Exactly one of client_reference / activity_log_sid. Found at any age: a send in doubt never ages out of its key.'),
      activity_log_sid: z.string().length(18).startsWith('ln_al_').nullable().optional()
        .describe('The attempt a 409 or an earlier check named (ln_al_…); it takes no place. An attempt of another account is 404.'),
      linkedin_conversation_sid: CONVERSATION_SID.nullable().optional()
        .describe('Place, next to client_reference: the thread the send named or landed in. One place at most; a thread of another account is 404.'),
      ln_member_id: z.string().max(64).nullable().optional()
        .describe("Place, next to client_reference: the person's member id (digits)."),
      profile_urn: z.string().max(128).nullable().optional()
        .describe('Place, next to client_reference: the recipient id the send was given (ln_id ACoAA…, sn_id ACwAA…, or a Recruiter id).'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinMessage, CheckSentResult),
    annotations: { title: 'Check whether a LinkedIn message went out', ...LIVE_READ },
  },
];
