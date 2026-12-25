// Entity: LinkedIn Account (gtm.service.linkedin)
// Source of truth: product/research/gtm.service.linkedin/entities/linkedin_accounts.md
// Format: registry v2, where each tool carries route metadata so the generic
// dispatcher can drive it. 25 tools: 23 on the linkedin-accounts route group
// (incl. the explicit-skill endorse pair, 2026-09-02, and the account-wide
// smart-limit switch, 2026-09-10), plus the 2 follow-edge
// writes that sit on /api/linkedin-followings/ and are filed here because this
// file is the research file that owns that edge (see the block above
// follow_linkedin_member). Smart-limits (3 more) share the
// /mcp/linkedin/accounts mount from their own entity file, so the mount stands
// at 27 of its 27 budget: the NEXT tool added to either package breaks worker
// boot, since resolveMounts throws at module scope. Count before you add.
//
// That budget was 25 until the explicit-skill endorse pair landed on
// 2026-09-02 and pushed the mount to 27. (An earlier unsigned raise to 27, by
// the 2026-08-07 self-account feeds, was resolved back to the default 25 on
// 2026-08-09 by collapsing tools.) The current raise is recorded, with that
// history and the reason it is still unsigned, in
// apps/worker/src/mounts.config.ts. Read it before adding the 28th tool: the
// answer there may well be a collapse or a split, not another raise.
//
// 2026-10-08: invite_linkedin_members_to_event is declared here (its route is
// /api/linkedin-accounts/{sid}/invite-to-event and this file is the research
// home) but RIDES ON /mcp/linkedin/network, with the invitation verbs it is
// gated with (can_act_linkedin_connections); the accounts mount sits at 29 of
// its 29. The exclusion on the accounts mount, the tool selector on the network
// mount and the tool's own `mount` field are the whole binding.
//
// 2026-11-04: invite_linkedin_members_to_follow_company follows it exactly (its
// route is /api/linkedin-accounts/{sid}/invite-to-follow-company, the same
// batch with a company page as the inviter, the same permission), declared
// here and riding on /mcp/linkedin/network, 23 -> 24 of its 25.
//
// 2026-12-10: delete_linkedin_account (DELETE /api/linkedin-accounts/{sid}, the
// delete of an account whose antidetect browser is already gone) is declared
// here and RIDES ON /mcp/linkedin/browsers beside delete_antidetect_browser:
// it is the account half of that delete, under the same permission
// (can_manage_linkedin_accounts), and the accounts mount sits at 29 of its 29.
// The exclusion on the accounts mount, the tool selector on the browsers mount
// and the tool's own `mount` field are the whole binding.

import { z } from 'zod';
import type { ToolDefinition } from '@gtm/mcp-runtime/types';
import {
  AccessIdentityValueActorTypeEnum,
  HandoverRoleEnum,
  filterOp,
  usageMetaField,
  McpActionResponse,
  McpAsyncActionResponse,
  McpCascadeDeleteRequestSchema,
  McpCascadeDeleteResponse,
  McpGetRequestSchema,
  McpGetResponse,
  McpSearchRequestSchema,
  McpSearchResponse,
  McpUpdateResponse,
} from '@gtm/mcp-shared';

const SID = z.string().length(18).startsWith('ln_ac_')
  .describe('LinkedIn account sid (ln_ac_…).');

// LinkedinAccountStatusEnum, in its PHP order. Named once and reused by the
// item projection and the status filter so the two cannot drift apart.
const LinkedinAccountStatus = z.enum([
  'new',
  'initial_syncing',
  'active',
  'sync_failed',
  'shared_out',
  'subscription_required',
]);
// The account's LinkedIn Recruiter status (2026-09-15; the has_recruiter flag became this).
const LinkedinAccountRecruiterStatus = z.enum(['active', 'signed_out']);

// The caller's own reference on the endorsement verbs (2026-11-12): the same
// meaning as on the sends, and the key of the resolve read of a slug-only target.
const ENDORSE_CLIENT_REFERENCE = z.string().max(255).nullable().optional()
  .describe('Your own reference for this action (a task id; max 255, never parsed). Stored on the action\'s activity log rows and a filter of search_linkedin_account_activity_log. When the target is named by a slug alone, the one profile read that finds its URN is keyed by it and the person (journaled as <client_reference>:resolve:<16 hex>), so a metering caller can pair that read with its task. Unlike a send\'s key it answers no repeat: a repeated call endorses again.');

// Target person for outward/probe actions: at least one identifier (backend-validated).
const Target = z.object({
  ln_id: z.string().max(128).nullable().optional().describe('Regular-profile URN (ACoAA…). A URN of another surface in this key is filed by what it is.'),
  sn_id: z.string().max(128).nullable().optional().describe('Sales Navigator URN (ACwAA…).'),
  recruiter_id: z.string().max(128).nullable().optional().describe('Recruiter (talent) id (AEMAA…): names the member it decodes to.'),
  ln_member_id: z.string().max(64).nullable().optional().describe('The member number: the digits, or urn:li:member:<n>.'),
  nickname: z.string().max(2048).nullable().optional().describe('Vanity slug, or any profile link or id: read by its shape.'),
}).describe("Target person, by any identifier: at least one of ln_id / sn_id / recruiter_id / ln_member_id / nickname. The key the verb's wire takes is found for you: your team's own rows, then the stored corpus, then ONE lite profile read on the acting account; the answer says which (result.target_resolved_via: \"ledger\", \"corpus\", \"browser\", or null when the input already held the key).");

// Item projection: mirrors LinkedinAccountDomain (research §Domain) field-by-field.
// Trailing .passthrough() is forward-compat only (backend may add fields).
// Counts stays passthrough: the counts block is an auto-computed .groups
// distribution with no fixed shape documented (research §Groupable fields).
const LinkedinAccount = z.object({
  // PK → tenant → FK
  sid: z.string(),
  team_sid: z.string(),
  antidetect_browser_sid: z.string(),

  // Lifecycle state (LinkedinAccountStatusEnum). It is NOT derivable from the
  // timestamps: shared_out and subscription_required say the account is
  // unusable for reasons no clock records, and new / initial_syncing /
  // sync_failed are the onboarding phases initial_sync_completed_at alone
  // cannot tell apart (null means both "never started" and "failed").
  //
  // The describe below exists because of a live incident (2026-08-21): a
  // health summary echoed this field as "all active" while half the fleet was
  // signed out. The field READS like health and is not.
  status: LinkedinAccountStatus
    .describe('Platform lifecycle (onboarding phases and hold states), NOT health and NOT login state: a sender signed out of LinkedIn still reads "active" here. Login state lives on the bound browser, request include antidetect_browser and read its status (login_issue means signed out, restricted means signed out AND the public profile is gone from LinkedIn, so a re-login alone will not fix it; account_mismatch means signed in as ANOTHER LinkedIn member: sign that member out in the cloud browser, then sign in as this account).'),

  // Sharing linkage (sharing rework). Non-null only while the account is inside
  // a share; share_role says which side of it this row is.
  account_share_sid: z.string().nullable(),
  share_role: HandoverRoleEnum.nullable(),

  // Contact identity
  ln_id: z.string().nullable(),
  ln_member_id: z.string().nullable(),
  sn_id: z.string().nullable(),
  nickname: z.string().nullable(),
  recruiter_seat_id: z.string().nullable()
    .describe("The account's own LinkedIn Recruiter seat number (the talent ts_seat), stamped by the premium check when the recruiter probe says yes and cleared when it says no. Every recruiter sync / thread read / reply dispatches with it; null with recruiter_status set means the seat is not stamped yet: run check_linkedin_account_premium_subscription with checks: ['recruiter']."),
  recruiter_contract_id: z.string().nullable()
    .describe('The Recruiter contract (talent ts_contract number) the stamped seat belongs to, from the same seat read. A seat only means something inside its contract: hiring-project urns embed it, and a member on several contracts holds a different seat on each.'),
  recruiter_session_expires_at: z.string().nullable()
    .describe("When the Recruiter (enterprise) session of the bound browser profile runs out (ISO 8601): the expiry of LinkedIn's li_a cookie, read by the premium check from the account's running browser (the plugin's own cookie jar; the antidetect vendor's cookie store is consulted only for a platform-owned profile whose browser did not answer), the clock, never the value. LinkedIn issues that session for 30 days when the seat holder enters the LinkedIn password on the Recruiter sign-in page. Past this clock the account's recruiter_status turns signed_out (the session sweep confirms it in the browser's cookie jar within 15 minutes) and every recruiter tool answers 409 recruiter_reauth_required, whose context.account_url is the account's page where the seat holder signs in again through the cloud browser. Null = no clock (not read, or the session cookie was not seen, which is not a verdict; recruiter_status is the verdict)."),

  // Display essentials
  full_name: z.string().nullable(),
  avatar_url: z.string().nullable(),

  // The operator tag. Team-authored, never synced from LinkedIn (no snapshot
  // apply and no enrich path writes it), and PRIVATE to the owning workspace:
  // a share hands over the ACCOUNT, not the owner's private note, so a
  // borrowing team reads null here whatever the owner wrote. Its one writer is
  // set_linkedin_account_label. Null means unset, not empty string.
  label: z.string().nullable(),

  // Premium / Sales-Navigator flags
  has_premium: z.boolean(),
  has_sn: z.boolean(),
  recruiter_status: LinkedinAccountRecruiterStatus.nullable()
    .describe("The account's LinkedIn Recruiter status. null = no Recruiter seat (the premium check's recruiter probe said no, or never ran). active = the seat's Recruiter (enterprise) session answers talent calls. signed_out = LinkedIn Recruiter asks the seat holder for the LinkedIn password again (about every 30 days), or to confirm its sign-in acknowledgement page for the contract once: every recruiter tool answers 409 recruiter_reauth_required (recruiter_acknowledgement_required for the page) and the recruiter sync waits until the seat holder signs in through the cloud browser from the account's page (the 409's context.account_url); the status returns to active by itself once they have. Filter on it to find seats that need their holder."),
  // The account-wide smart-limit switch (2026-09-10): one boolean for every
  // bucket. true = the warmup governs the caps and a typed daily_limit /
  // delay_in_seconds on any limit row is refused (409
  // smart_limits_governed); false = the caps run as typed. Its one writer is
  // set_linkedin_account_smart_limits.
  smart_limits_enabled: z.boolean(),
  // The InMail balances. LinkedIn keeps one InMail pool per product and moves
  // nothing between them, so each pool the platform can read has its own
  // field, both written only by the premium check's credits step.
  inmail_credits: z.number().nullable()
    .describe("The Sales Navigator seat's InMail balance (the LSS_INMAIL grant), read only while the account holds a seat and cleared when the seat goes. Null = never read, the last read failed, or the seat was just lost; not zero."),
  premium_inmail_credits: z.number().nullable()
    .describe("The Premium plan's own InMail balance (Premium Career / Business), read off LinkedIn's Premium page for a Premium account WITHOUT a Sales Navigator seat (a seat holder's linkedin.com InMail is the seat's grant above) and cleared when the plan goes. Null = never read or the last read could not be parsed; not zero."),
  recruiter_inmail_credits: z.number().nullable()
    .describe("The Recruiter contract's own InMail balance (what Recruiter's Usage Overview shows as InMail credits), read off the talent API for an account with an ACTIVE Recruiter seat and cleared when the seat goes; a signed-out seat keeps its last number. LinkedIn grants Recruiter InMails per contract and moves nothing between its products, so this is the pool send_linkedin_recruiter_message spends, not the two above. Null = never read or the last read could not be parsed; not zero."),
  last_premium_check_at: z.string().nullable(),

  // Per-entity sync clocks
  last_connections_sync_at: z.string().nullable(),
  last_conversations_sync_at: z.string().nullable(),
  last_sales_navigator_conversations_sync_at: z.string().nullable(),
  last_recruiter_conversations_sync_at: z.string().nullable(),
  last_connection_requests_sync_at: z.string().nullable(),
  last_connection_invitations_sync_at: z.string().nullable(),
  last_followers_sync_at: z.string().nullable(),
  last_snapshot_at: z.string().nullable(),

  // Initial-sync gate (one-way latch)
  initial_sync_completed_at: z.string().nullable(),
  initial_sync_held_at: z.string().nullable().describe('When THIS onboarding first parked on a smart-limit budget (the daily self_account_sync allowance ran out before the initial set was done); null = never held. Kept after the latch, cleared by reset-sync.'),
  initial_sync_hold_reason: z.string().nullable().describe("The run's park code at that moment: limit:daily_saturation, limit:held or limit:linkedin_quota_hit."),

  // Heartbeat
  last_heartbeat_at: z.string().nullable(),

  // Configuration: shared Value objects, Partial<Record<enum, …>> ⇒ .partial()
  sync_config: z.object({
    entries: z.object({
      connections: z.object({ interval_minutes: z.number() }),
      conversations: z.object({ interval_minutes: z.number() }),
      sales_navigator_conversations: z.object({ interval_minutes: z.number() }),
      recruiter_conversations: z.object({ interval_minutes: z.number() }),
      connection_requests: z.object({ interval_minutes: z.number() }),
      connection_invitations: z.object({ interval_minutes: z.number() }),
      premium_check: z.object({ interval_minutes: z.number() }),
      snapshot_check: z.object({ interval_minutes: z.number() }),
      followers: z.object({ interval_minutes: z.number() }),
    }).partial().describe('Per-track sync-interval overrides, keyed by sync track. An inbox track at 15 is real-time mode: the browser stays awake inside the sync window.'),
    timezone: z.string().describe('IANA timezone the window is evaluated in.'),
    window: z.array(z.object({
      day_of_week: z.number().int().min(1).max(7),
      start_minute: z.number().int().min(0).max(1439),
      end_minute: z.number().int().min(1).max(1440),
    })).describe('Weekly sync-activity window blocks; empty = always open.'),
  }).partial().nullable(),
  webhook_config: z.object({
    connections: z.object({ enabled: z.boolean(), since: z.string().nullable() }),
    connection_requests: z.object({ enabled: z.boolean(), since: z.string().nullable() }),
    connection_invitations: z.object({ enabled: z.boolean(), since: z.string().nullable() }),
    conversations: z.object({ enabled: z.boolean(), since: z.string().nullable() }),
    sales_navigator_conversations: z.object({ enabled: z.boolean(), since: z.string().nullable() }),
    recruiter_conversations: z.object({ enabled: z.boolean(), since: z.string().nullable() }),
    messages: z.object({ enabled: z.boolean(), since: z.string().nullable() }),
    followers: z.object({ enabled: z.boolean(), since: z.string().nullable() }),
    snapshot: z.object({ enabled: z.boolean(), since: z.string().nullable() }),
    strike_log: z.object({ enabled: z.boolean(), since: z.string().nullable() }),
    limits: z.object({ enabled: z.boolean(), since: z.string().nullable() }),
  }).partial().nullable(),

  // Audit: AccessIdentityValue (shared)
  created_by: z.object({
    actor_type: AccessIdentityValueActorTypeEnum,
    actor_sid: z.string().nullable(),
    team_sid: z.string(),
    permissions: z.record(z.unknown()),
    request_sid: z.string().nullable().optional(),
    reason: z.string().nullable(),
  }),

  // Timestamps
  created_at: z.string(),
  updated_at: z.string(),
  deleted_at: z.string().nullable(),
}).passthrough();

// Typed counters (research §LinkedinAccountCounts) so the schema itself teaches
// what a health read can lean on. `groups` stays undeclared under the trailing
// .passthrough(): it is always an empty map on this entity.
const LinkedinAccountCounts = z.object({
  total_count: z.number().int().describe('Rows matching the filter.'),
  with_sn_count: z.number().int().describe('Accounts with has_sn = true.'),
  with_premium_count: z.number().int().describe('Accounts with has_premium = true.'),
  with_recruiter_count: z.number().int().describe('Accounts with a Recruiter seat (recruiter_status active or signed_out).'),
  active_today_count: z.number().int()
    .describe('Heartbeat since today 00:00 UTC. Server UTC day boundary, not schedule-aware.'),
  stale_count: z.number().int()
    .describe('Heartbeat cold for over 24h or never set. Not schedule-aware, so out-of-window quiet time also counts.'),
  // Optional ONLY for deploy-order tolerance: the worker must not fail parsing
  // a backend that predates the counter. Tighten to required once the linkedin
  // service with signed_out_count is on prod.
  signed_out_count: z.number().int().optional()
    .describe('Accounts whose bound live browser sits in login_issue, restricted or account_mismatch, meaning SIGNED OUT of LinkedIn (account_mismatch: signed in as another LinkedIn member instead). Non-zero says senders need attention even when every item shows status "active" (that field is lifecycle, not login state). Attribute per row via include antidetect_browser.'),
  // Optional for the same deploy-order reason as signed_out_count.
  restricted_count: z.number().int().optional()
    .describe('The subset of signed_out_count whose browser sits in restricted: right after the logout the platform read the public profile from another account and LinkedIn had none for the member, so the account is restricted (or closed) and a re-login alone will not bring it back. Tell the user to sort it out with LinkedIn first.'),
}).passthrough();

const LinkedinAccountFilter = z.object({
  q: z.string().optional().describe('Full-text LIKE over full_name + nickname + label, so it is the substring path for the operator tag too. Identity ids (ln_member_id, sn_id) are exact-match fields, not q targets.'),

  // Lifecycle state. This filter (and the item field) used to be absent, under a
  // comment claiming the account carried no status enum and that its state was
  // derived from the timestamps and from the bound browser. That stopped being
  // true when the sharing rework added LinkedinAccountStatusEnum and the column
  // behind it, and LinkedinAccountFilter declares `status`.
  status: filterOp(LinkedinAccountStatus, ['eq', 'ne', 'in', 'nin']).optional()
    .describe('Lifecycle state. active = usable; shared_out = lent to another team; subscription_required = plan lapsed. NOT a login-state axis: signed-out senders still match active, filter them by reading the included antidetect_browser per row.'),

  // Identity / linkage (exact-match; substring on full_name/nickname is via q).
  sid: filterOp(z.string(), ['eq', 'in']).optional(),
  antidetect_browser_sid: filterOp(z.string(), ['eq', 'in']).optional(),
  account_share_sid: filterOp(z.string(), ['eq', 'in', 'is_null']).optional()
    .describe('is_null:false = the account is currently inside a share.'),
  ln_id: filterOp(z.string(), ['eq', 'ne', 'in', 'nin', 'is_null']).optional(),
  ln_member_id: filterOp(z.string(), ['eq', 'ne', 'in', 'nin', 'is_null']).optional(),
  sn_id: filterOp(z.string(), ['eq', 'ne', 'in', 'nin', 'is_null']).optional(),
  recruiter_seat_id: filterOp(z.string(), ['eq', 'ne', 'in', 'nin', 'is_null']).optional()
    .describe('is_null:false = the Recruiter seat number is stamped, so the recruiter sync and thread tools can run on this account.'),
  recruiter_contract_id: filterOp(z.string(), ['eq', 'ne', 'in', 'nin', 'is_null']).optional()
    .describe('Exact match on the Recruiter contract number the stamped seat belongs to.'),
  recruiter_session_expires_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt', 'is_null']).optional()
    .describe('lt:<now> = seat holders whose Recruiter session clock has run out (recruiter_status eq:signed_out is the confirmed verdict); is_null:false = the clock was read.'),
  nickname: filterOp(z.string(), ['eq', 'in', 'is_null']).optional(),
  full_name: filterOp(z.string(), ['eq', 'in', 'is_null']).optional(),
  avatar_url: filterOp(z.string(), ['is_null']).optional()
    .describe('Display-completeness predicate only (is_null); the URL value is not a filter axis.'),

  // The operator tag. Exact-match only, the same way full_name and nickname are:
  // substring matching over it is what q does. Filterable but NOT sortable:
  // LinkedinAccountSortableFieldEnum deliberately leaves it out, because the tag
  // is sparse and a page ordered by it would be mostly the untagged rows.
  label: filterOp(z.string(), ['eq', 'ne', 'in', 'nin', 'is_null']).optional()
    .describe("The owning team's private tag on the account (pod, campaign, owner). eq / in for whole-tag matches, is_null:true for the untagged senders and is_null:false for the tagged ones; for a substring use q."),

  // Premium / Sales-Navigator flags.
  has_premium: filterOp(z.boolean(), ['eq']).optional(),
  has_sn: filterOp(z.boolean(), ['eq']).optional(),
  recruiter_status: filterOp(LinkedinAccountRecruiterStatus, ['eq', 'ne', 'in', 'nin', 'is_null']).optional()
    .describe('null = no Recruiter seat. eq:signed_out = seat holders who have to sign in to Recruiter again (their recruiter sync and Recruiter tools wait); eq:active = seats whose session answers.'),
  smart_limits_enabled: filterOp(z.boolean(), ['eq']).optional()
    .describe('The account-wide smart-limit switch. eq:false lists every hand-managed sender (caps typed by hand, no warmup protection).'),
  inmail_credits: filterOp(z.number().int(), ['eq', 'ne', 'gte', 'lte', 'gt', 'lt', 'is_null']).optional()
    .describe('The Sales Navigator seat grant. is_null:true = never read or last parse failed.'),
  premium_inmail_credits: filterOp(z.number().int(), ['eq', 'ne', 'gte', 'lte', 'gt', 'lt', 'is_null']).optional()
    .describe('The Premium plan pool (seatless Premium accounts). gte:1 = senders with Premium InMails left; is_null:true = never read.'),
  recruiter_inmail_credits: filterOp(z.number().int(), ['eq', 'ne', 'gte', 'lte', 'gt', 'lt', 'is_null']).optional()
    .describe('The Recruiter contract pool (accounts with an active Recruiter seat). eq:0 = seats that cannot open a new Recruiter thread until the monthly refresh; is_null:true = never read.'),
  last_premium_check_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt', 'is_null']).optional(),

  // Per-entity sync clocks (staleness / scheduler predicates).
  last_connections_sync_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt', 'is_null']).optional(),
  last_conversations_sync_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt', 'is_null']).optional(),
  last_sales_navigator_conversations_sync_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt', 'is_null']).optional(),
  last_recruiter_conversations_sync_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt', 'is_null']).optional(),
  last_connection_requests_sync_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt', 'is_null']).optional(),
  last_connection_invitations_sync_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt', 'is_null']).optional(),
  last_snapshot_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt', 'is_null']).optional(),

  // Onboarding gate + heartbeat.
  initial_sync_completed_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt', 'is_null']).optional(),
  initial_sync_held_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt', 'is_null']).optional().describe('is_null:false = onboardings that parked on the daily budget part-way'),
  initial_sync_hold_reason: filterOp(z.string(), ['eq', 'ne', 'in', 'nin', 'is_null']).optional()
    .describe('Onboarding gate; is_null:true = still onboarding, is_null:false = ready.'),
  last_heartbeat_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt', 'is_null']).optional(),

  // Timestamps.
  created_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt']).optional(),
  updated_at: filterOp(z.string(), ['gte', 'lte', 'gt', 'lt']).optional(),
  deleted_at: filterOp(z.string(), ['is_null', 'gte', 'lte']).optional()
    .describe('Default scope is { is_null: true } (live accounts).'),
}).partial();

// ─── Self-read insight projections (rows 40 / 41, LIVE since 2026-07-30) ───
//
// Both are transient: the account row is the envelope item, these are the action
// `result` payloads and nothing is persisted.
//
// Scores are z.number(), never z.number().int(). A live SSI read is 53.496 with
// pillars 11.546 / 7.2 / 9.75 / 25. The research file's "0-100" and "each 0-25"
// describe the RANGE, and reading them as an integer type truncates a real
// measurement. Note that a whole-number score still encodes as `25` in JSON, so
// consumers must accept both forms of number.
const LinkedinAccountSsiResult = z.object({
  status: z.string()
    .describe('success, failed or skipped. On anything but success the scores in ssi are zeros and no reading, and error_code and error_message beside this field say why: linkedin_403 when the account has no Sales Navigator seat.'),
  ssi: z.object({
    active_seat: z.boolean()
      .describe('Whether LinkedIn reports a live Sales Navigator seat on the account. Also false on a read that did not succeed, where it says nothing about the seat.'),
    overall: z.number().describe('0-100, the sum of the four pillars. Fractional.'),
    pillars: z.object({
      professional_brand: z.number(),
      find_right_people: z.number(),
      insight_engagement: z.number(),
      strong_relationship: z.number(),
    }).describe('The four SSI components, each 0-25 and fractional.'),
    group_ranks: z.array(z.object({
      group_type: z.string().describe('INDUSTRY or NETWORK. Open string: a group LinkedIn adds must surface, not vanish.'),
      rank: z.number().int().describe('Percentile standing inside the group, lower is better.'),
      group_size: z.number().int(),
      industry: z.string().nullable().optional().describe('Present on the INDUSTRY group only.'),
      overall: z.number().describe('SSI recomputed within this comparison group.'),
    })).describe('Peer-group standings. Empty when the read failed.'),
  }),
}).passthrough();

const LinkedinAccountAnalyticsResult = z.object({
  status: z.string().describe('Plugin dispatch status for this read.'),
  analytics: z.object({
    date_from: z.string().describe('Window start actually reported on, YYYY-MM-DD.'),
    date_to: z.string(),
    metrics: z.record(z.object({
      total: z.number().int().describe('Period total, equal to the sum of the daily series.'),
      change_percent: z.number().nullable()
        .describe('Magnitude of the change vs the prior period. UNSIGNED: pair it with change_direction, and when that is null the direction is genuinely unknown.'),
      change_direction: z.enum(['up', 'down']).nullable()
        .describe('Often null in practice, including when change_percent is present. Treat null as unknown, never as flat or as up.'),
      daily: z.array(z.object({ date: z.string(), value: z.number().int() }))
        .describe('One point per day in the window, UTC dates. value is SIGNED: engagements is a daily delta and a retracted reaction shows as a below-zero day; never clamp it, the total is the sum.'),
    })).describe('Keyed by wire metric name (impressions, engagements today). An OPEN map: new dashboard cards appear as new keys.'),
  }),
}).passthrough();

// ─── Self-read FEED projections (the three readers the node shipped 2026-08-07) ───
//
// Same transient shape as the two insight reads above: the account row is the
// envelope item, these are the action `result` payloads, and nothing is
// persisted. What is new is paging, and the three page differently enough that
// they cannot share a row type.
//
// THE ABSENT-VS-NULL CONTRACT, and why every optional field below carries BOTH
// .nullable() and .optional(). The research file states the wire fact: every
// node parser assigns `undefined` for a field it could not read, the plugin
// frame is JSON.stringify'd, so the key is DELETED and "key missing" is the one
// unknown state. It also tells the backend not to normalize that into a null.
// But BaseValue::toArray() is get_object_vars(), so a value object that simply
// declares `?string $headline = null` emits `"headline": null` and cannot
// produce an absence at all. The projector does not exist yet, so pinning this
// schema to one of the two forms would just be a guess about which way the
// backend resolves it. `.nullable().optional()` is the union and cannot
// disagree with either, and it is exactly the shape this file already uses for
// the one genuinely-absent field it ships today (`industry` on the SSI group
// rank). What must NOT happen is a field being present with a MEANINGFUL null,
// so read null and missing as the same thing everywhere on these three rows.
//
// The same reasoning covers the sales-nav sub-objects from the other side: the
// node decides primary_cta / lead / account presence from the raw decoration
// being non-null, never from an inner field surviving the coercers, so `lead:
// {}` with nothing in it is a real answer and every inner field is optional.
//
// None of the three carries a total, and none carries a has-more flag. The only
// end-of-feed signal is next_page_cursor being absent.
const SelfFeedPaging = (pageSizeNote: string) => z.object({
  // page_size / page_cursor are typed non-optional by the research file, but
  // nullable here on purpose: fetchSelf answers a NON-success plugin response
  // with result: [], and fromWire([]) is required to tolerate that WITHOUT
  // inventing a page, which leaves nothing truthful to put in either field.
  page_size: z.number().int().nullable().describe(pageSizeNote),
  page_cursor: z.string().nullable()
    .describe('Absolute offset of the page just read, as a string. It is not an opaque token, but treat it as one.'),
  next_page_cursor: z.string().nullable().optional()
    .describe('Pass back as `cursor` to get the next page. ABSENT means the feed is over, and that is the ONLY end signal: there is deliberately no total and no has-more flag.'),
});

// The Recruiter (talent) seat read, talent/api/talentMe: a decorated singleton
// where any field may be absent, so every scalar is nullable and stays PRESENT
// (a fixed-shape object, not a feed row). The identity tokens the wire also
// carries are credentials and are never surfaced.
const LinkedinAccountRecruiterSeat = z.object({
  owner_seat_id: z.string().nullable()
    .describe('The ts_seat number of this session: what the recruiter sync and thread tools dispatch with. Null when talentMe carried no seat decoration.'),
  contract_id: z.string().nullable().describe('The ts_contract number.'),
  contract_seat_urn: z.string().nullable().describe('urn:li:ts_contract_seat:(urn:li:ts_contract:N,urn:li:ts_seat:M), verbatim.'),
  profile_id: z.string().nullable().describe('The talent (AEMAA…) id of the logged-in recruiter.'),
  first_name: z.string().nullable(),
  last_name: z.string().nullable(),
  headline: z.string().nullable(),
  public_profile_url: z.string().nullable(),
  picture_url: z.string().nullable().describe('Largest avatar artifact.'),
  using_multiple_contracts: z.boolean().nullable()
    .describe('True when the recruiter holds seats on several contracts; the sync uses the session default seat.'),
  seat_state: z.string().nullable().describe('"ACTIVE" observed. Open vocabulary.'),
  contract_name: z.string().nullable(),
  contract_type: z.string().nullable().describe('"AGENCY2" observed. Open vocabulary.'),
  account_name: z.string().nullable(),
  company_name: z.string().nullable(),
  credits: z.array(z.object({
    granted: z.number().int(),
    left: z.number().int(),
    type: z.string().describe('The credit kind, e.g. PROFILE_UNLOCK. Open vocabulary.'),
  }).passthrough()).describe('Contract credit grants. Empty when the wire carried none.'),
  can_access_mailbox: z.boolean().nullable().describe('Seat entitlement. Null when the entitlement list itself was absent, which is not the same as false.'),
  can_send_paid_inmail: z.boolean().nullable().describe('Seat entitlement: the cheapest pre-flight before send_linkedin_recruiter_message. Null when the entitlement list was absent.'),
}).passthrough();

const LinkedinAccountRecruiterSeatResult = z.object({
  recruiter_seat: LinkedinAccountRecruiterSeat,
}).passthrough();

// One row of LinkedIn's Recruiter contract chooser (talentContractOptions): a
// contract the member can act under. Every scalar but contract_id is nullable
// on the wire; `category` is an open vocabulary (INDIVIDUAL and CORPORATE seen).
const LinkedinAccountRecruiterContract = z.object({
  contract_id: z.string().describe('The ts_contract number: what select_linkedin_account_recruiter_contract takes. Never a urn.'),
  contract_urn: z.string().nullable().describe('urn:li:ts_contract:N, verbatim.'),
  contract_name: z.string().nullable(),
  category: z.string().nullable()
    .describe('CORPORATE = a Recruiter seat on a company contract; INDIVIDUAL = a LinkedIn Job Posting contract on the personal account, never a Recruiter seat. Open vocabulary.'),
  description: z.string().nullable(),
  sso_enabled: z.boolean().nullable(),
  application_instance_urn: z.string().nullable(),
  enterprise_profile_urn: z.string().nullable(),
  enterprise_account_id: z.string().nullable().describe('Parsed from enterprise_profile_urn; null when its shape did not match.'),
  enterprise_profile_id: z.string().nullable(),
}).passthrough();

const LinkedinAccountRecruiterContractsResult = z.object({
  recruiter_contracts: z.array(LinkedinAccountRecruiterContract)
    .describe('The chooser rows, contract_id first. Empty when the chooser offers nothing selectable.'),
  current_contract_id: z.string().nullable()
    .describe("The contract the account's seat is stamped under (recruiter_contract_id), null when no seat is stamped: on a member with several contracts that is the row to select."),
}).passthrough();

const LinkedinAccountSelectRecruiterContractResult = z.object({
  recruiter_contract: LinkedinAccountRecruiterContract.nullable().describe('The row the browser was bound to.'),
  owner_seat_id: z.string().nullable().describe("The ts_seat under the bound contract, off LinkedIn's answer; null when the answer carried none."),
  profile_id: z.string().nullable().describe('The talent (AEMAA…) id of the recruiter under the bound contract.'),
  redirect_url: z.string().nullable().describe('Where LinkedIn sends the chooser next. Informational.'),
  seat_stamped: z.boolean()
    .describe('True when recruiter_seat_id and recruiter_contract_id were stamped from this answer; false when it carried no seat, in which case the browser is bound and the next premium check (checks: [\'recruiter\']) stamps the pair.'),
}).passthrough();

// The one recruiter list with a real total: hiring projects. Optional paging
// keys are ABSENT, never null.
const LinkedinAccountHiringProjectsResult = z.object({
  hiring_projects: z.object({
    elements: z.array(z.object({
      urn: z.string()
        .describe('The compound urn:li:ts_hiring_project:(urn:li:ts_contract:<c>,<p>), verbatim.'),
      project_id: z.string().nullable().describe('Parsed from the urn; null when the shape did not match (the urn stays authoritative).'),
      contract_id: z.string().nullable(),
      name: z.string().describe("Free-form project name, verbatim: unicode bold and leading spaces are the recruiter's own text, never trimmed."),
    }).passthrough()).describe('Most recently accessed first.'),
    paging: z.object({
      page_size: z.number().int().nullable().describe('Rows asked for on this page (the wire default when the call omitted page_size).'),
      page_cursor: z.string().optional().describe('The offset of the page just read, as a string. Treat it as opaque.'),
      next_page_cursor: z.string().optional().describe('Pass back as `cursor` to get the next page. ABSENT means the list is over.'),
      total: z.number().int().optional().describe('Exact total of projects.'),
    }).passthrough(),
  }).passthrough(),
}).passthrough();

// A profile-views row. `position` and `is_anonymous` are the only two fields
// LinkedIn always fills; everything else depends on what the card rendered.
const LinkedinAccountProfileViewRow = z.object({
  position: z.number().int()
    .describe("LinkedIn's own rank for this viewer, read off the card. Server-authored and the sort key, ascending."),
  is_anonymous: z.boolean()
    .describe('True when the viewer browsed in private mode. Branch on this FIRST: an anonymous row has a descriptor instead of a name, a search url instead of a profile, and no member ids at all.'),
  display_name: z.string().nullable().optional()
    .describe('The viewer name. On an ANONYMIZED row this holds the descriptor LinkedIn shows instead, e.g. "Someone at Acme" or "Executive Director in the software industry".'),
  headline: z.string().nullable().optional(),
  network_distance: z.string().nullable().optional()
    .describe('Rendered degree: "1st" / "2nd" / "3rd". LinkedIn prefixes the line with punctuation, which is stripped before you see it.'),
  url: z.string().nullable().optional()
    .describe('Profile url for a named viewer. For an ANONYMIZED viewer it is a PEOPLE-SEARCH url instead, so there is nothing to open and it is not an identity key.'),
  public_identifier: z.string().nullable().optional()
    .describe('Vanity slug, taken from url. Never present on an anonymized row, because that url is a search rather than a profile.'),
  profile_id: z.string().nullable().optional()
    .describe('ACoA member id. Present only when the card offered the MESSAGE action, which depends on network distance.'),
  member_urn: z.string().nullable().optional()
    .describe('urn:li:member:N. Present only when the card offered the CONNECT action. A row may carry this, profile_id, both, or neither.'),
  image_url: z.string().nullable().optional()
    .describe('Viewer avatar. An anonymized card renders a ghost placeholder and carries none.'),
  company_logo_url: z.string().nullable().optional(),
  viewed_at_text: z.string().nullable().optional()
    .describe('RENDERED relative text, exactly as LinkedIn printed it, e.g. "Viewed 1w ago". Locale-bound and not parseable: this feed ships no machine-readable date anywhere.'),
  mutual_connections_text: z.string().nullable().optional()
    .describe('Rendered shared-connections line, e.g. "3 mutual connections".'),
}).passthrough();

// A catch-up nurture card. `position` is the only always-present field, and it
// is the one field on this row you must NOT key on.
const LinkedinAccountCatchUpCardRow = z.object({
  position: z.number().int()
    .describe('Index in the feed. OURS, not LinkedIn\'s: it counts the cards that parsed, so a card we could not read shifts every card after it. Key a card by card_urn.'),
  card_urn: z.string().nullable().optional()
    .describe('urn:li:prop:(TYPE,id): the id of the NURTURE PROMPT, not of the member and not of a post. The only stable key on the row.'),
  type: z.string().nullable().optional()
    .describe('Prompt type, taken off the urn. Captured so far: BIRTHDAY, JOB_CHANGE, WORK_ANNIVERSARY. OPEN vocabulary, so treat an unseen value as valid rather than as an error.'),
  display_name: z.string().nullable().optional()
    .describe('The person the card is about, as rendered. May carry emoji that a profile field would not.'),
  prompt_text: z.string().nullable().optional()
    .describe('The card\'s second line, e.g. "Celebrate Jane\'s recent birthday on Aug 6". The date exists ONLY here, as rendered words.'),
  suggested_message: z.string().nullable().optional()
    .describe('The label LinkedIn printed on the card\'s primary button, which for these cards is the one-click message itself, e.g. "Happy birthday!".'),
  message_sent: z.boolean().nullable().optional()
    .describe('True when this account already sent that card\'s message, so the card is spent. NULL means LinkedIn reported nothing for it, which is NOT the same as false.'),
  first_name: z.string().nullable().optional(),
  last_name: z.string().nullable().optional(),
  url: z.string().nullable().optional(),
  public_identifier: z.string().nullable().optional(),
  profile_id: z.string().nullable().optional(),
  member_urn: z.string().nullable().optional(),
  image_url: z.string().nullable().optional(),
}).passthrough();

// The three sales-nav sub-objects. Each is null when the alert carried no such
// decoration, and fully keyed with nulls when it carried an empty one: presence
// is decided upstream by the raw block being non-null, never by its contents.
const LinkedinAccountSalesNavCta = z.object({
  text: z.string().nullable().optional(),
  type: z.string().nullable().optional()
    .describe('VIEW_UPDATE, MESSAGE, SAVE_LEAD and so on. Open vocabulary, same as the alert type.'),
  action_target: z.string().nullable().optional(),
}).passthrough();

const LinkedinAccountSalesNavLead = z.object({
  entity_urn: z.string().nullable().optional(),
  first_name: z.string().nullable().optional(),
  last_name: z.string().nullable().optional(),
  full_name: z.string().nullable().optional(),
  degree: z.number().int().nullable().optional()
    .describe('Network distance as a NUMBER, so 1 is a 1st-degree connection. Not the rendered "1st" string the profile-views feed uses.'),
  saved: z.boolean().nullable().optional().describe('Whether this lead is saved in Sales Navigator.'),
  image_url: z.string().nullable().optional(),
}).passthrough();

const LinkedinAccountSalesNavAccount = z.object({
  entity_urn: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  saved: z.boolean().nullable().optional().describe('Whether this company is saved as an account in Sales Navigator.'),
  image_url: z.string().nullable().optional(),
}).passthrough();

// A Sales Navigator alert. notification_urn is the one guaranteed field: a raw
// row carrying no id is dropped before it reaches us, which is why the paging
// of this reader deliberately counts raw rows and not these.
const LinkedinAccountSalesNavNotificationRow = z.object({
  notification_urn: z.string()
    .describe('urn:li:notificationV2:(...). The row identity, and the only field always present.'),
  type: z.string().nullable().optional()
    .describe('Alert kind. Captured so far: ACCOUNT_SHARED_UPDATE, LEAD_SHARED_UPDATE, LEAD_ACCEPTED_INVITATION, LEAD_POSITION_CHANGE_NEW_COMPANY, LEAD_POSITION_CHANGE_SAME_COMPANY, LEAD_PROFILE_VIEW_SIGNAL, EMPLOYEE_AT_ACCOUNT_PROFILE_VIEW. OPEN vocabulary: never validate against that list, LinkedIn adds kinds.'),
  headline: z.string().nullable().optional().describe('Rendered headline, e.g. "Suggested lead: Jane shared a post".'),
  body_text: z.string().nullable().optional().describe('The shared post text. Shared-update alerts only.'),
  subline: z.string().nullable().optional().describe('Secondary line, e.g. "Acme Corp, Head of Sales".'),
  published_at: z.number().int().nullable().optional()
    .describe('UNIX epoch MILLISECONDS, passed through exactly as LinkedIn sent it. The ONLY machine-readable timestamp across all three self feeds, and the field to sort on, because the feed itself comes back ordered by relevance.'),
  read: z.boolean().nullable().optional(),
  score: z.number().nullable().optional()
    .describe("LinkedIn's own relevance score for the alert. This is what the feed order is built on."),
  action_target: z.string().nullable().optional()
    .describe('Main click-through: the post for a shared update, the sales profile page otherwise.'),
  entity_url: z.string().nullable().optional()
    .describe('The lead or account sales page, present EVEN WHEN action_target points at a post. Use it when you want the person rather than the thing they did.'),
  associated_entity_urn: z.string().nullable().optional()
    .describe('urn:li:share:N for a shared update; a member urn or a position-change urn on the person-level alerts.'),
  subject_entity_urn: z.string().nullable().optional()
    .describe('urn:li:fs_salesProfile:(...) of the lead the alert is about.'),
  company_urn: z.string().nullable().optional().describe('urn:li:fs_salesCompany:N, on account-level alerts.'),
  primary_cta: LinkedinAccountSalesNavCta.nullable().optional()
    .describe('The action LinkedIn suggests for this alert. Present or null; when present, every field inside it may still be null.'),
  lead: LinkedinAccountSalesNavLead.nullable().optional()
    .describe('The lead this alert is about. Present or null; when present, every field inside it may still be null.'),
  account: LinkedinAccountSalesNavAccount.nullable().optional()
    .describe('The company this alert is about, on account-level kinds. Same presence rule as lead.'),
  image_url: z.string().nullable().optional().describe('The card image, largest rendition.'),
}).passthrough();

const LinkedinAccountProfileViewsResult = z.object({
  status: z.string().describe('Plugin dispatch status for this read.'),
  profile_views: z.object({
    elements: z.array(LinkedinAccountProfileViewRow)
      .describe('The viewers on this page, newest first. Empty on a page that rendered with nothing on it, and ALSO empty when the read failed: check status.'),
    paging: SelfFeedPaging('Rows on this page as requested (the wire default is 10). It is what we ASKED for, not what came back.'),
  }),
}).passthrough();

const LinkedinAccountCatchUpResult = z.object({
  status: z.string().describe('Plugin dispatch status for this read.'),
  catch_up: z.object({
    elements: z.array(LinkedinAccountCatchUpCardRow)
      .describe('The nurture cards on this page. Empty on an exhausted feed, and ALSO empty when the read failed: check status.'),
    paging: SelfFeedPaging('Always 10. LinkedIn\'s own request carries no count knob, so the page is server-fixed and this number does not track how many rows actually came back.'),
  }),
}).passthrough();

const LinkedinAccountSalesNavNotificationsResult = z.object({
  status: z.string().describe('Plugin dispatch status for this read.'),
  sales_nav_notifications: z.object({
    elements: z.array(LinkedinAccountSalesNavNotificationRow)
      .describe('The alerts on this page, ordered by LinkedIn relevance rather than by time. Can be SHORTER than page_size while the feed continues, because rows without an id are dropped.'),
    // Kept nested rather than flattened to num_unseen, because that is the
    // shape the research file specifies and the whole block is absent when
    // LinkedIn sent no numeric counter. This is the ONLY one of the three
    // readers that fills metadata at all: the other two must not grow an empty
    // one for symmetry.
    metadata: z.object({
      num_unseen: z.number().int()
        .describe('Unseen alerts across the WHOLE feed, not on this page. NOT a row total, and not a count of anything returned here.'),
    }).nullable().optional()
      .describe('Absent whenever LinkedIn did not send a numeric unseen counter.'),
    paging: SelfFeedPaging('Rows on this page as requested (the wire default is 50). It is what we ASKED for, and elements can be shorter.'),
  }),
}).passthrough();

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const ACT = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DANGER = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
const groupOutcomeAdvice = 'Check the group in LinkedIn before repeating a call whose outcome is unknown.';
const GroupMembershipInput = z.object({
  sid: SID,
  group_ln_id: z.string().regex(/^[0-9]+$/).max(64).describe('Numeric group ID as a string, as returned by the groups search.'),
  ...usageMetaField,
});
const GroupMembersPageInput = GroupMembershipInput.extend({
  page_size: z.number().int().min(1).max(100).nullable().optional(),
  cursor: z.string().regex(/^[0-9]{1,15}$/).nullable().optional(),
});
const GroupMembersOutput = McpActionResponse(z.null(), z.object({
  status: z.string(),
  members: z.object({
    elements: z.array(z.object({
      membership_urn: z.string(), profile_id: z.string(), first_name: z.string().nullable(), last_name: z.string().nullable(),
      headline: z.string().nullable(), public_identifier: z.string().nullable(), picture_url: z.string().nullable(),
      status: z.string().describe('LinkedIn group role: OWNER, MANAGER or MEMBER.'),
      joined_at: z.number().int().nullable().describe('Membership start in Unix milliseconds.'),
      primary_action: z.string().nullable(), badges: z.array(z.string()),
      member_distance: z.string().nullable().describe('Relationship to the viewer: self, 1st, 2nd, 3rd or out_of_network.'),
      compose_option_type: z.string().nullable(), paid_inmail: z.boolean().nullable(),
    })),
    paging: z.object({
      total: z.number().int().optional(), page_size: z.number().int(), page_cursor: z.string(), next_page_cursor: z.string().optional(),
      unavailable_offsets: z.array(z.number().int().nonnegative()).optional().describe('Absolute positions of members whose profiles LinkedIn could not return. These positions count toward the page size.'),
    }),
  }).nullable(),
}).passthrough());

function groupMembershipContract<A extends string, L extends string, S extends z.ZodTypeAny>(action: A, logAction: L, status: S) {
  const outputSchema = McpActionResponse(LinkedinAccount, z.object({
    group_ln_id: z.string(),
    status,
    activity_log: z.object({
      sid: z.string().min(1),
      action_type: z.literal(logAction),
      status: z.literal('success'),
    }).passthrough().describe('Dispatch record for this group membership action.'),
  })).extend({ action: z.literal(action), item: LinkedinAccount });
  const receipt = outputSchema.omit({ meta: true }).extend({ item: LinkedinAccount.pick({ sid: true }) });
  return {
    inputSchema: GroupMembershipInput,
    outputSchema,
    writeReceipt: {
      advice: groupOutcomeAdvice,
      matches(envelope: unknown, args: Record<string, unknown>) {
        const parsed = receipt.safeParse(envelope);
        return parsed.success && parsed.data.result !== undefined
          && parsed.data.item.sid === args.sid && parsed.data.result.group_ln_id === args.group_ln_id;
      },
    },
  };
}

// One profile image (photo / background) the way create-post takes a picture:
// exactly one of file_base64 / url; the type and size are sniffed from the
// bytes server-side, so a caller's file_type is a hint at most.
const ProfileImageInput = z.object({
  file_base64: z.string().min(1).optional()
    .describe('The image bytes: a data:<mime>;base64,<...> URL or bare base64, encoded by a tool (never typed out). Exactly one of file_base64 or url.'),
  url: z.string().url().max(2048).optional()
    .describe('An https URL of the image file itself (PNG, JPEG, GIF or WEBP), downloaded by us from a public host. Exactly one of file_base64 or url; a request_media_upload file_url works once uploaded.'),
  file_name: z.string().min(1).max(255).optional().describe('Optional; derived from the type when omitted.'),
  file_type: z.string().startsWith('image/').optional().describe('Optional; the real type is read off the bytes.'),
  file_byte_size: z.number().int().min(1).optional(),
});

const PositionDate = z.object({
  month: z.number().int().min(1).max(12),
  year: z.number().int().min(1900).max(2100),
});
// Same posture as DANGER, but idempotentHint is TRUE because the live probe of
// 2026-08-06 proved it rather than assumed it: follow and unfollow were each
// called twice against the same member and the repeat returned the same
// terminal following_state with an empty errors[]. The pair keeps
// destructiveHint (and therefore `dangerous: true`, which the registry ties to
// it) because they are outward writes on a real identity that spend a §9 write
// bucket, exactly like their neighbours visit-profile and endorse-skill. The
// research file's own annotation line guessed destructiveHint: false for
// follow; that predates this convention and the registry would reject it
// alongside dangerous: true, so the file convention wins.
const DANGER_IDEM = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

// Shared result of the explicit-skill endorsement pair (endorse-skill-by-id /
// unendorse-skill). Wire truth, live-captured 2026-09-02: both voyager actions
// answer 200 with a { value: {entityUrn, endorsedByViewer, endorsementCount,
// ...} } envelope, surfaced here null-tolerant.
const SkillVerbResult = z.object({
  activity_log: z.object({}).passthrough()
    .describe('The dispatch row (linkedin-account-activity-log), action_type endorse_skills or unendorse_skills.'),
  skill_id: z.string().describe("Echoes the caller's skill_id."),
  endorsed_skill_urn: z.string().nullable()
    .describe('The echoed request skill urn urn:li:fsd_profileEndorsedSkill:(<profileId>,<skillId>), read from value.entityUrn; null when LinkedIn omitted it.'),
  endorsed_by_viewer: z.boolean().nullable()
    .describe('The authoritative post-action state of THIS viewer\'s endorsement: true after endorse, false after unendorse; null when absent. A stronger verification signal than the urn echo, needs no cache-busting read.'),
  endorsement_count: z.number().int().nullable()
    .describe('The global endorser counter for the skill. Moves with everyone\'s endorsements, so assert direction not an absolute; null when absent.'),
  target_resolved_via: z.enum(['ledger', 'corpus', 'browser']).nullable().optional()
    .describe('How the target this call named was resolved to the key the wire takes: null = nothing to resolve, ledger / corpus = known for free, browser = ONE extra LinkedIn request was made for it.'),
}).passthrough();

// Each sync track's floor and default in minutes (gtm.lib.common
// LinkedinAccountSyncConfigKeyEnum::floorIntervalMinutes() / defaultIntervalMinutes()).
// The sync worker never runs a track sooner than its floor (its due scan cuts
// there), and since 2026-10-17 update-sync-config refuses an entry below it with
// 422 interval_below_platform_floor instead of storing a value that never ran.
// The three inboxes go down to 15, which is real-time mode: the browser of the
// account stays awake for as long as its sync window is open, so the realtime
// push delivers new messages in seconds and the pass every 15 minutes is the
// net under it. The rest go down to an hour; the snapshot keeps its day.
const SYNC_TRACKS = {
  connections: { floor: 60, default: 180 },
  conversations: { floor: 15, default: 180 },
  sales_navigator_conversations: { floor: 15, default: 120 },
  recruiter_conversations: { floor: 15, default: 120 },
  connection_requests: { floor: 60, default: 720 },
  connection_invitations: { floor: 60, default: 720 },
  premium_check: { floor: 60, default: 360 },
  snapshot_check: { floor: 1320, default: 1320 },
  followers: { floor: 60, default: 1440 },
} as const;

const SyncTrackInterval = (track: keyof typeof SYNC_TRACKS) => z.object({
  interval_minutes: z.number().int().min(SYNC_TRACKS[track].floor)
    .describe(`Minutes between two ${track} syncs: ${SYNC_TRACKS[track].floor} or more (${SYNC_TRACKS[track].default} when the track is left out).`),
});

// The first sync of an account, the block every surface reads: the `initial_sync`
// include of search and get (told in prose on LinkedinAccountInclude), and typed
// here for reset-sync's answer, which carries it because a reset opens the first
// sync again. The backend builds both from one service, so they read the same.
// `state` is a described string, not an enum: the backend keeps the three words
// as constants (LinkedinAccountInitialSyncService), so no PHP enum pins a list.
const LinkedinAccountInitialSync = z.object({
  state: z.string()
    .describe('syncing = reads are going out. waiting_for_reads = the sync is paced and goes on by itself at resumes_at. waiting_for_browser = start the browser or sign in again, nothing moves until then.'),
  conversations_synced: z.number().int().nonnegative()
    .describe('Threads the sync has saved so far.'),
  resumes_at: z.string().nullable()
    .describe('ISO 8601: when the reads open again (waiting_for_reads), else null.'),
  estimated_completion_at: z.string().nullable()
    .describe('ISO 8601: about when the sync is through and sending opens. Null in the first minutes and while the browser is down.'),
  estimated_days_left: z.number().int().nonnegative().nullable()
    .describe("How many more times the day's reads open before that; 0 = today."),
});

const LinkedinAccountResetSyncResult = z.object({
  reset_types: z.array(z.string())
    .describe('The tracks that were reset.'),
  enqueued_at: z.string(),
  initial_sync: LinkedinAccountInitialSync.nullable()
    .describe('The first sync the reset opened: its state and about when it is through. Nothing is sent from the account until then.'),
});

// One ref per reset track. It promises no time of its own: until 2026-12-02 each
// carried a flat 90 to 180 seconds, and a large inbox takes a day of the account's
// reads or more. The estimate is the account's, or null.
const LinkedinAccountResetSyncPendingRef = z.object({
  activity_log_sid: z.string(),
  expected_completion_seconds: z.number().int().nonnegative().nullable()
    .describe("Seconds until the account's sync should be through, the moment result.initial_sync.estimated_completion_at names; null while that is not known yet. The same on every ref: sending opens when the whole sync finishes, not one track."),
  webhook_events: z.array(z.string()),
}).passthrough();

const base = {
  service: 'linkedin',
  entity: 'linkedin_accounts',
  mount: 'linkedin.accounts',
} as const;

// Both closed sets come from the route's own rules(): a 422 on an `in:` rule
// says the value is invalid, never which values are valid, so the tool has to
// carry the list or the agent is guessing.
const LinkedinAccountInclude = z.enum([
  'antidetect_browser',
  'linkedin_account_smart_limits',
  'linkedin_account_snapshot',
  'linkedin_account_quota_hits',
  'linkedin_account_block_log',
  'linkedin_account_block_log_counts',
  'linkedin_connections_counts',
  'linkedin_connection_requests_counts',
  'linkedin_connection_invitations_counts',
  'linkedin_conversations_counts',
  'linkedin_followers_counts',
  'initial_sync',
]).describe('antidetect_browser carries the sender LOGIN and runtime state (browser status login_issue means signed out of LinkedIn, restricted means signed out and the public profile is gone, a LinkedIn restriction; account_mismatch means signed in as another LinkedIn member, whom error_reason names; also error_reason, logout_count, last_logout_at). The account item alone cannot answer "is this sender signed in": its status field is lifecycle. Health data: linkedin_account_smart_limits (budgets and holds), linkedin_account_snapshot (latest warmup score), linkedin_account_quota_hits / linkedin_account_block_log (last 50 incident rows each), *_counts (child tallies). initial_sync is the first sync of a new account, null once it is done: state (syncing | waiting_for_reads = the day\'s reads are used and it goes on by itself at resumes_at | waiting_for_browser = start the browser or sign in again), conversations_synced, estimated_completion_at and estimated_days_left (0 = today; both null in the first minutes and while the browser is down). A large account takes days on purpose: reading it in one go is not safe, so the platform paces it. Until it is done outbound verbs wait and the limits are provisional, set when it finishes. Say that, not that something is stuck.');

const LinkedinAccountSortable = z.enum([
  'created_at',
  'updated_at',
  'last_premium_check_at',
  'last_snapshot_at',
  'last_heartbeat_at',
  'last_connections_sync_at',
  'last_conversations_sync_at',
  'last_sales_navigator_conversations_sync_at',
  'last_recruiter_conversations_sync_at',
  'recruiter_session_expires_at',
  'last_connection_requests_sync_at',
  'last_connection_invitations_sync_at',
  'initial_sync_completed_at',
  'inmail_credits',
  'full_name',
]);

// ─── the outbound follow edge (matrix rows 96 / 97) ─────────────────────
//
// follow_linkedin_member / unfollow_linkedin_member are the WRITE twins of
// get_linkedin_account_my_following above. They sit on a different route group
// (/api/linkedin-followings/) and a different backend bundle
// (LinkedinFollowingController), and they are filed in THIS package anyway
// because linkedin_accounts.md is the research file that owns the whole follow
// edge: there is no linkedin_followings.md, and research-parity resolves a
// package back to a research file by entity stem, so a linkedin_followings
// package would turn both tools into printed skips instead of checked rows.
//
// linkedin_account_sid travels in the BODY rather than as {sid} in the path
// because the handler mirrors LinkedinFollowerController, which has no /{sid}
// route either. That is why these two do not reuse SID / Target above.
const FOLLOWING_ACCOUNT_SID = z.string().length(18).startsWith('ln_ac_')
  .describe('LinkedIn account sid (ln_ac_…): the account that does the following. Identity-bound, so it is REQUIRED: the verbs below act AS this account. Travels in the body; this route group has no /{sid} path.');

// The same at-least-one rule as Target above, restated with the bounds
// LinkedinFollowingFollowRequest states (ln_id 128 / sn_id 64 / nickname 100)
// so an over-long value is refused here instead of costing a browser dispatch.
const FollowTarget = z.object({
  ln_id: z.string().max(128).nullable().optional()
    .describe('LinkedIn member id (ACoAA…). Dispatched straight through as the wire\'s profile_id, so a target carrying one needs no member lookup.'),
  sn_id: z.string().max(128).nullable().optional().describe('Sales Navigator member id.'),
  recruiter_id: z.string().max(128).nullable().optional().describe('Recruiter (talent) id (AEMAA…): names the member it decodes to.'),
  ln_member_id: z.string().max(64).nullable().optional().describe('The member number: the digits, or urn:li:member:<n>.'),
  nickname: z.string().max(2048).nullable().optional()
    .describe('Public profile slug, the vanity name in the profile URL (a whole profile link is read too). Pass it whenever you know it, INCLUDING alongside ln_id: it rides the wire as public_identifier and saves LinkedIn a member-resolution round trip, cutting the action from three requests to two. A nickname-ONLY target costs an extra profile read before the action instead.'),
}).describe('Target person, by any identifier: at least one of ln_id / sn_id / recruiter_id / ln_member_id / nickname. Best case is a member id plus the nickname. result.target_resolved_via says how a missing member id was come by.');

// The §4.12a dispatch row. Kept open rather than re-declaring
// LinkedinAccountActivityLogDomain, which its own package owns.
const FOLLOWING_ACTIVITY_LOG = z.object({}).passthrough()
  .describe('Full dispatch row (linkedin-account-activity-log) per §4.12a.');

// following_state is typed as an OPEN string on purpose, in both results. The
// SDK types it `string | null`, so pinning a two-member union here would ship
// narrower than the wire and break the day LinkedIn relabels the button. The
// equality check against the expected terminal state is the backend's success
// predicate, not this type.
const FollowResult = z.object({
  activity_log: FOLLOWING_ACTIVITY_LOG,
  followed: z.boolean()
    .describe('The wire field, mirrored. Always true in a 200, and never the proof on its own: the backend returns 200 only when the terminal following_state confirmed the direction.'),
  following_state: z.string()
    .describe('The follow button state AFTER the action, read off the wire. Always Following in a 200.'),
  message: z.string().nullable().describe('LinkedIn\'s own toast, when it sent one.'),
  is_retryable: z.boolean().describe('LinkedIn\'s own retry hint, passed through untouched.'),
  target_resolved_via: z.enum(['ledger', 'corpus', 'browser']).nullable().optional()
    .describe('How the target this call named was resolved to the key the wire takes: null = nothing to resolve, ledger / corpus = known for free, browser = ONE extra LinkedIn request was made for it.'),
}).passthrough();

const UnfollowResult = z.object({
  activity_log: FOLLOWING_ACTIVITY_LOG,
  unfollowed: z.boolean()
    .describe('The wire field, mirrored. Always true in a 200, and never the proof on its own: the backend returns 200 only when the terminal following_state confirmed the direction.'),
  following_state: z.string()
    .describe('The follow button state AFTER the action, read off the wire. Always Follow in a 200, meaning the button reverted to its pre-follow label.'),
  message: z.string().nullable().describe('LinkedIn\'s own toast, when it sent one.'),
  is_retryable: z.boolean().describe('LinkedIn\'s own retry hint, passed through untouched.'),
  target_resolved_via: z.enum(['ledger', 'corpus', 'browser']).nullable().optional()
    .describe('How the target this call named was resolved to the key the wire takes: null = nothing to resolve, ledger / corpus = known for free, browser = ONE extra LinkedIn request was made for it.'),
}).passthrough();

// invite_linkedin_members_to_event (2026-10-08). The wire takes voyager member
// ids only (the SDK puts each into urn:li:fsd_profile:<id>). A target is named
// by any identifier (2026-11-12) and the backend finds that id: a Sales
// Navigator id, a member number or a slug resolves to it from the team's rows
// or the corpus, else by one profile read before the batch.
const EventInviteTarget = z.object({
  ln_id: z.string().max(128).nullable().optional()
    .describe('LinkedIn member id (ACoAA...), sent as is in the batch. The address to prefer: it costs no lookup.'),
  sn_id: z.string().max(128).nullable().optional().describe('Sales Navigator id (ACwAA…): resolved to the member id the batch takes.'),
  recruiter_id: z.string().max(128).nullable().optional().describe('Recruiter (talent) id (AEMAA…).'),
  ln_member_id: z.string().max(64).nullable().optional().describe('The member number: the digits, or urn:li:member:<n>.'),
  nickname: z.string().max(2048).nullable().optional()
    .describe('Public profile slug, the vanity name in the profile URL, or the whole profile link. A target with no ln_id resolves to it from your team\'s rows or the stored corpus, else by one profile read (self_account_sync) before the batch; next to ln_id it is ignored, the id is the address.'),
}).describe('One person to invite, by any identifier: at least one key. result.targets_resolved_via lists how each member id was come by, in this order.');

// The page-follow invitation (2026-11-04) takes the same targets.
const CompanyFollowInviteTarget = EventInviteTarget;

const CompanyFollowInviteResult = z.object({
  activity_log: z.object({}).passthrough()
    .describe('The one dispatch row of the batch (linkedin-account-activity-log) per §4.12a; action_type invite_to_follow_company.'),
  success: z.boolean()
    .describe("The wire's own flag, mirrored: true when LinkedIn took the batch and every element it answered was 200 or 201. Always true in a 200; a false is the 409 company_follow_invite_rejected."),
  company_ln_id: z.string().describe('The page the batch invited to, echoed.'),
  profile_ids: z.array(z.string())
    .describe('The member ids LinkedIn was given, resolved and deduped, in the order of the targets: a caller who addressed people by nickname learns the ids here.'),
  targets_resolved_via: z.array(z.enum(['ledger', 'corpus', 'browser']).nullable()).optional()
    .describe('How each target was resolved to the id the wire takes, in the order given: null = nothing to resolve, ledger / corpus = known for free, browser = ONE extra LinkedIn request was made for that target.'),
}).passthrough();

const GroupInviteTarget = EventInviteTarget.refine(target => Object.values(target).some(value => value?.trim()),
  'Provide at least one member identifier.');

// The backend also accepts a Voyager ID, a LinkedIn URN or a profile URL in the nickname field.
function groupInviteDirectProfileId(target: z.infer<typeof GroupInviteTarget>): string | undefined {
  const supplied = [target.ln_id, target.sn_id, target.recruiter_id]
    .map(id => id?.trim()).find(id => id?.startsWith('ACoAA'));
  if (supplied || !target.nickname) return supplied;

  const address = target.nickname.trim();
  const urn = /^urn:li:[A-Za-z_]+:\(?(ACoAA[A-P][A-Za-z0-9_-]{33})(?:[,)]|$)/.exec(address);
  if (urn) return urn[1];
  const profileLink = /linkedin\.com\/(?:[a-z]{2,3}(?:-[a-z]{2,3})?\/|mwlite\/)?(?:in|sales\/(?:people|lead)|talent\/profile)\/([^/?#,]+)/i.exec(address);
  try {
    const id = decodeURIComponent(profileLink?.[1] ?? address).trim();
    return /^ACoAA[A-P][A-Za-z0-9_-]{33}$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

const GroupInviteInput = GroupMembershipInput.extend({ targets: z.array(GroupInviteTarget).min(1).max(25) });
const GroupInviteResult = z.object({
  activity_log: z.object({ sid: z.string().min(1), action_type: z.literal('invite_to_group'), status: z.literal('success') }).passthrough(),
  success: z.literal(true),
  group_ln_id: GroupMembershipInput.shape.group_ln_id,
  profile_ids: z.array(z.string().min(1)).min(1).max(25).describe('Distinct member IDs sent, in caller order.'),
  targets_resolved_via: CompanyFollowInviteResult.shape.targets_resolved_via.unwrap(),
}).passthrough();
const GroupInviteOutput = McpActionResponse(LinkedinAccount, GroupInviteResult).extend({
  action: z.literal('invite-to-group'),
  item: LinkedinAccount,
});
const GroupInviteReceipt = GroupInviteOutput.extend({
  item: LinkedinAccount.pick({ sid: true }),
  meta: GroupInviteOutput.shape.meta.pick({ trace_id: true }),
});
const groupInviteAdvice = 'Check which group invitations landed in LinkedIn before trying again.';

const EventInviteResult = z.object({
  activity_log: z.object({}).passthrough()
    .describe('The one dispatch row of the batch (linkedin-account-activity-log) per §4.12a; action_type invite_to_event.'),
  success: z.boolean()
    .describe("The wire's own flag, mirrored: true when LinkedIn took the batch and every element it answered was 200 (already invited) or 201 (created). Always true in a 200; a false is the 409 event_invite_rejected."),
  event_ln_id: z.string().describe('The event the batch went to, echoed.'),
  profile_ids: z.array(z.string())
    .describe('The member ids LinkedIn was given, resolved and deduped, in the order of the targets: a caller who addressed people by nickname learns the ids here.'),
  targets_resolved_via: z.array(z.enum(['ledger', 'corpus', 'browser']).nullable()).optional()
    .describe('How each target was resolved to the id the wire takes, in the order given: null = nothing to resolve, ledger / corpus = known for free, browser = ONE extra LinkedIn request was made for that target.'),
}).passthrough();

export const linkedinAccountsTools: ToolDefinition[] = [
  {
    ...base,
    name: 'search_linkedin_accounts',
    description:
      'List LinkedIn accounts (senders) on the team with operator filters, sort and cursor pagination, plus an always-present counts block (total, premium / SN / Recruiter, active_today, stale, signed_out). Also the way to find an account sid for account-scoped tools. For ANY health or availability question, request include antidetect_browser: login state lives on the bound browser row, whose status login_issue means the sender is signed out of LinkedIn. The item status field is platform lifecycle and stays active through a logout, so never read it as health. counts.signed_out_count flags signed-out senders even without the include; per-row attribution needs it. A full sender health summary combines antidetect_browser with linkedin_account_smart_limits, linkedin_account_snapshot (warmup score) and linkedin_account_block_log_counts. A new account syncs first: include initial_sync for its state and the estimated end. Items with includes are large: page a fleet with page_size 10 or less and follow next_cursor.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/search' },
    operation: 'search',
    envelope: 'search',
    availability: 'ga',
    dangerous: false,
    inputSchema: McpSearchRequestSchema(LinkedinAccountFilter, LinkedinAccountInclude, LinkedinAccountSortable),
    outputSchema: McpSearchResponse(LinkedinAccount, undefined, LinkedinAccountCounts),
    annotations: { title: 'Search LinkedIn accounts', ...RO },
  },
  {
    ...base,
    name: 'get_linkedin_account',
    description: 'Fetch a single LinkedIn account by sid, with optional eager-loaded relations. For login or health state add include antidetect_browser: browser status login_issue means the sender is signed out of LinkedIn, while the item status field is platform lifecycle, not login state. While the first sync of the account runs (initial_sync_completed_at null) include initial_sync says what it is doing and about when it is through; outbound verbs wait and the limits are set when it is done.',
    toolClass: 'trivial',
    route: { service: 'linkedin', method: 'GET', pathTemplate: '/api/linkedin-accounts/{sid}', sidParam: 'sid' },
    operation: 'get',
    envelope: 'get',
    availability: 'ga',
    dangerous: false,
    inputSchema: McpGetRequestSchema('ln_ac_', LinkedinAccountInclude),
    outputSchema: McpGetResponse(LinkedinAccount),
    annotations: { title: 'Get LinkedIn account', ...RO },
  },
  {
    ...base,
    // Rides on /mcp/linkedin/browsers with delete_antidetect_browser (see the
    // header of this file): the accounts mount is at its cap.
    mount: 'linkedin.browsers',
    name: 'delete_linkedin_account',
    description:
      'Delete (soft-delete) one LinkedIn account whose antidetect browser is already gone: destructive, protected (preview then confirm). It frees the LinkedIn member, so another team can connect it; a later sign-in in this team brings back the same sid with its history. An account whose browser is live is refused with 409 conflict (context.reason=account_has_browser, context.antidetect_browser_sid) and nothing changes: delete that browser with delete_antidetect_browser, which takes the account with it. The original of an account lent out is refused too (account_shared_out): recall the share first. The cascade fails the account\'s pending activity rows. A row already deleted answers already_deleted: true and changes nothing, so a call repeated after a lost answer is safe.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'DELETE', pathTemplate: '/api/linkedin-accounts/{sid}', sidParam: 'sid' },
    operation: 'delete',
    envelope: 'delete_cascade',
    availability: 'ga',
    dangerous: true,
    inputSchema: McpCascadeDeleteRequestSchema('ln_ac_'),
    outputSchema: McpCascadeDeleteResponse,
    // Idempotent: the same call again answers already_deleted and changes nothing.
    annotations: { title: 'Delete LinkedIn account', ...DANGER_IDEM },
  },
  {
    ...base,
    // ONE tool for the four steps of the §5.7 subscription refresh, merged
    // 2026-08-09. `check_linkedin_account_recruiter_access` and
    // `..._sales_nav_access` were steps 3 and 2 exposed as their own tools over
    // their own backend routes; both routes are DELETED and this `checks` member
    // is what replaces them (product/KNOWLEDGE.md §4.10: one tool per action, the
    // caller picks the scope).
    //
    // 🛑 The path stays STATIC on purpose. The first attempt gave this tool a
    // templated `/check-{capability}` segment, which the registry can express via
    // `route.pathParams` - and six gates (coverage, contract-parity x2,
    // oracle-freshness, enum-parity, research-parity) key a tool by its LITERAL
    // pathTemplate against the oracle's route list, so every one of them went red.
    // Widening six safety gates to fit one tool was the wrong trade; moving the
    // selection into the BODY of one real route is the right one.
    //
    // ⚠️ A narrow `checks` now PERSISTS, which the two deleted tools did not: they
    // ran through `fetchSelf`, returned the raw wire body and wrote nothing.
    // Eugene's call - asking LinkedIn a question and discarding the answer leaves
    // the row stale for no gain.
    name: 'check_linkedin_account_premium_subscription',
    description:
      'Refresh the account\'s subscription state and persist it: Premium, the Sales Navigator and Recruiter seats, and the InMail balances (self-probe, no target, no credits). `checks` picks which of those four to run and omitting it runs all four, which is the call you want when you just need the picture. Ask for a subset when you need one answer cheaply: `recruiter` reads a marker in the already-open tab, while the full run opens a background tab for the profile. Each result is written to the account record, and a probe that fails leaves the previous value alone rather than clearing it, so a failure never reads as "seat lost". On the full run a false Premium settles both seats without probing them, because each includes Premium. A Recruiter seat whose member holds several contracts is bound to the only corporate contract on offer by this check itself; with several on offer the seat stays unstamped until the seat holder picks one in the account\'s browser.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/check-premium', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      checks: z.array(z.enum(['premium', 'sales_nav', 'recruiter', 'inmail_credits'])).min(1).max(4).nullable().optional()
        .describe('Which steps to run. OMIT for all four, which is the normal call. `premium` reads the profile flag and, on a full run, settles both seats when it comes back false. `sales_nav` and `recruiter` probe one seat each and are the cheap ones. `inmail_credits` reads the pool the plan has: the Sales Navigator grant into inmail_credits with a seat, the Premium plan\'s own balance into premium_inmail_credits for a Premium account without one, and, next to either, the Recruiter contract\'s own balance into recruiter_inmail_credits for an ACTIVE Recruiter seat (LinkedIn keeps the three pools apart; a signed-out seat is not read and keeps its last number). An account with no Premium has no pool: on a full run the step is skipped (last known balances kept), and naming it in `checks` for one is refused with 422 `premium_required`. Asking for a subset skips the rest entirely, so nothing you did not ask for is re-read or re-written.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount),
    annotations: { title: 'Check premium subscription', ...RO },
  },
  {
    ...base,
    name: 'check_linkedin_account_target_block',
    description:
      'Check whether this account can reach a person. A restricted profile (VoyagerServiceException) needs a successful independent read to confirm a new block. An inaccessible identifier (VoyagerUserVisibleException) cannot establish a block. Use outcome, not the exception alone. Stop retries on target_blocked.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/check-target-block', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      target: Target,
      force: z.boolean().optional().describe('Bypass a cached result and re-probe.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount, z.object({
      outcome: z.string().describe('The verdict is not_blocked, target_blocked, target_unavailable, inconclusive or skipped_recent. Only target_blocked confirms a block.'),
      block_log_sid: z.string().nullable(),
      already_recorded: z.boolean(),
      // An OpenAPI 3.0 string enum excludes null even with nullable set. A pattern keeps both contracts aligned.
      target_resolved_via: z.string().regex(/^(ledger|corpus|browser)$/).nullable().optional()
        .describe('Source of the resolved identifier (ledger, corpus or browser). Null when the input already supplied it.'),
      exceptionClass: z.string().optional().describe('Reported by the affected account only. VoyagerServiceException with GraphQL 404 indicates a restricted member. A block requires an independent read of the same member. VoyagerUserVisibleException with GraphQL 403 indicates an inaccessible profile, including an unknown identifier. Other LinkedIn classes may appear.'),
    }).passthrough()),
    annotations: { title: 'Check target reachability', ...ACT },
  },
  {
    ...base,
    name: 'get_linkedin_account_my_full_profile',
    description: 'Fetch the full self-profile of the connected LinkedIn account.',
    toolClass: 'trivial',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/get-my-full-profile', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ sid: SID, ...usageMetaField }),
    outputSchema: McpActionResponse(LinkedinAccount),
    annotations: { title: 'Get my full profile', ...RO },
  },
  {
    ...base,
    name: 'get_linkedin_account_my_lite_profile',
    description: "Fetch the lite self-profile of the connected account in two LinkedIn requests: its identifiers, the name in its parts (first_name, last_name, and full_name computed from them), the headline, the photo (picture_url, a signed link that expires) and its own contact card, in result.data. get_linkedin_account_my_full_profile carries the rest (position, company, location, counts, premium flags).",
    toolClass: 'trivial',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/get-my-lite-profile', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ sid: SID, ...usageMetaField }),
    outputSchema: McpActionResponse(LinkedinAccount),
    annotations: { title: 'Get my lite profile', ...RO },
  },
  {
    ...base,
    name: 'get_linkedin_account_my_sessions',
    description: 'List the active LinkedIn sessions for the connected account.',
    toolClass: 'trivial',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/get-my-sessions', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ sid: SID, ...usageMetaField }),
    outputSchema: McpActionResponse(LinkedinAccount),
    annotations: { title: 'Get my sessions', ...RO },
  },
  {
    ...base,
    name: 'get_linkedin_account_my_credits',
    description: 'Return the Sales Navigator InMail credit balance (the LSS_INMAIL grant) for the connected account. Requires a Sales Navigator seat: the balance is read from the Sales Navigator credits API, so an account without a seat is refused with 422 `sales_nav_required` instead of being dispatched into a guaranteed LinkedIn 403.',
    toolClass: 'trivial',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/get-my-credits', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ sid: SID, ...usageMetaField }),
    outputSchema: McpActionResponse(LinkedinAccount),
    annotations: { title: 'Get my credits', ...RO },
  },
  {
    ...base,
    name: 'get_linkedin_account_my_following',
    description: 'List who the connected account follows, newest-first: the follow-edge twin of get-my-followers (§5.8 latest-*). A null cursor refreshes then returns the head page; a non-null cursor is a read-only continuation over the already-refreshed head (no limit spend). Cursor-paginated.',
    toolClass: 'trivial',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/get-my-following', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      page_size: z.number().int().min(1).max(100).optional(),
      cursor: z.string().nullable().optional(),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount),
    annotations: { title: 'Get my following', ...RO },
  },
  {
    ...base,
    name: 'get_linkedin_account_my_ssi',
    description: "Read the connected account's Social Selling Index: the overall score, the four pillars it is the sum of (professional brand, finding the right people, engaging with insights, building relationships), and where the account stands inside its industry and its own network. Requires a Sales Navigator seat on the account (has_sn): LinkedIn closed the index to everyone else in September 2026, Premium accounts included. Without the seat LinkedIn refuses: the call answers 200 with result.status `failed`, error_code `linkedin_403` and every score 0, so check status before storing one. A seat with a stale Sales Navigator session is refused the same way: run check_linkedin_account_premium_subscription with checks [\"sales_nav\"], then read again. Identity-bound: the sid names the account whose own dashboard is read; there is no way to read someone else's SSI. Every score is FRACTIONAL (a real reading is 53.496, not 53), so do not round before comparing runs, the week-over-week movement is usually under a point.",
    toolClass: 'trivial',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/get-my-ssi', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ sid: SID, ...usageMetaField }),
    outputSchema: McpActionResponse(LinkedinAccount, LinkedinAccountSsiResult),
    annotations: { title: 'Get my SSI', ...RO },
  },
  {
    ...base,
    name: 'get_linkedin_account_my_analytics',
    description: "Read the connected account's creator content analytics over a date window: per metric (impressions, engagements) the daily series, the period total, and the percentage change against the prior period. Omit both dates to get the trailing 28 days, which is what the LinkedIn dashboard itself opens on. Supplying one date without the other is refused rather than half-defaulted, and a window running into the future is refused too (LinkedIn has no data there and would answer with zeroes that read like a collapse in reach). Identity-bound: this is the account's own dashboard, not a competitor read. The metrics map is open: new cards LinkedIn adds show up as extra keys. The 'Discovery' card (in-network vs out-of-network reach) is a separate component and is NOT included.",
    toolClass: 'trivial',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/get-my-analytics', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      date_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional()
        .describe('Window start, YYYY-MM-DD. Omit BOTH dates for the trailing 28 days; supplying only one is a 422.'),
      date_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional()
        .describe('Window end, YYYY-MM-DD. Must not precede date_from and must not be in the future.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount, LinkedinAccountAnalyticsResult),
    annotations: { title: 'Get my analytics', ...RO },
  },
  {
    // The three feeds below all answer "what is waiting for this account", and
    // an agent picking between them from tools/list alone will get it wrong
    // unless each description says what the OTHER two are. So each one names
    // its two siblings. They differ on more than content: only the sales-nav
    // one carries a real timestamp, only the catch-up one has no page size, and
    // only the sales-nav one needs a paid seat.
    //
    // All three take ...RO, though the research file's annotation line for each
    // says readOnlyHint: false. That line is the family default it inherited
    // from the self-account VERBS (visit-profile, endorse-skill), and the
    // shipped registry has never followed it for the getters: get-my-ssi,
    // get-my-analytics and get-my-following are all RO despite carrying the
    // same line. These three persist nothing and change nothing on LinkedIn, so
    // the file convention wins, exactly as it does for follow/unfollow below.
    ...base,
    name: 'get_linkedin_account_my_profile_views',
    description:
      "Who viewed this account's profile over the LAST 90 DAYS, newest first: the list behind linkedin.com/me/profile-views. Window and sort are fixed by LinkedIn and there is no filter, so \"who viewed me today\" means reading the top of the feed. Rows carry rendered text only (\"Viewed 1w ago\"), never a parseable date. An ANONYMIZED viewer arrives with is_anonymous true, a descriptor where the name goes, a people-search url instead of a profile, and no member ids, so branch on that flag before opening or keying a row. Served by the Premium viewer screen, so what a non-premium account gets back is unverified. Cursor-paginated, no total: pass paging.next_page_cursor back as `cursor` until it is absent. A short page is usually the end but can also be one card we could not read, so do not call the list complete. NOT the catch-up prompts (get_linkedin_account_my_catch_up) and NOT Sales Navigator alerts (get_linkedin_account_my_sales_nav_notifications).",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/get-my-profile-views', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      page_size: z.number().int().min(1).max(100).optional()
        .describe('Rows per page, 1..100. Prefer omitting it: 10 is the wire default and the only page size with capture evidence behind it, and if LinkedIn caps the page server side a bigger ask returns a short page that stops the loop after one call.'),
      cursor: z.string().nullable().optional()
        .describe('Pass paging.next_page_cursor back verbatim. Omitted or null starts at the top of the feed.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount, LinkedinAccountProfileViewsResult),
    annotations: { title: 'Get my profile views', ...RO },
  },
  {
    ...base,
    name: 'get_linkedin_account_my_catch_up',
    description:
      "The nurture cards on this account's My Network catch-up tab (linkedin.com/mynetwork/catch-up/all): birthdays, job changes and work anniversaries among its connections, each with the one-click message LinkedIn printed on the card's button. The \"who is worth congratulating today\" feed. READ ONLY: it lists prompts and sends nothing. message_sent means this account already answered that card, and null means LinkedIn said nothing, not no. NO page_size, deliberately: LinkedIn's own request carries no count knob, so the page is server-fixed at 10. Page with `cursor` instead, passing paging.next_page_cursor back until it is absent; an empty page is the end. Key a card by card_urn, which identifies the PROMPT rather than the person, since `position` is our own count and shifts whenever a card fails to parse. NOT profile views (get_linkedin_account_my_profile_views) and NOT Sales Navigator alerts (get_linkedin_account_my_sales_nav_notifications).",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/get-my-catch-up', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      // No page_size here on purpose. See the description: the wire has no
      // count field, so offering one would be inert and misleading.
      cursor: z.string().nullable().optional()
        .describe('Pass paging.next_page_cursor back verbatim. Omitted or null starts at the top of the feed.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount, LinkedinAccountCatchUpResult),
    annotations: { title: 'Get my catch-up cards', ...RO },
  },
  {
    ...base,
    name: 'get_linkedin_account_my_sales_nav_notifications',
    description:
      "This account's Sales Navigator alert feed, the bell on linkedin.com/sales/home: saved leads and accounts posting, changing job, accepting an invitation, or turning up in a profile-view signal. NEEDS A SALES NAVIGATOR SEAT on the account; without one we refuse up front rather than spend a run on a likely refusal. Ordered by LinkedIn's own RELEVANCE score, NOT reverse-chronological, so sort by published_at yourself before calling anything new. That field is epoch milliseconds and is the only machine-readable timestamp across the three self feeds. metadata.num_unseen counts unseen alerts feed-wide, not on this page, and is not a row total. Cursor-paginated, no total: pass paging.next_page_cursor back as `cursor` until it is absent. Alerts sent without an id are dropped, so a page can be shorter than page_size while the feed continues; never read a short page as the end here. NOT profile views (get_linkedin_account_my_profile_views) and NOT the catch-up prompts (get_linkedin_account_my_catch_up).",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/get-my-sales-nav-notifications', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      page_size: z.number().int().min(1).max(100).optional()
        .describe('Rows per page, 1..100 (the wire default is 50, which is what the Sales Navigator web client itself pages with).'),
      cursor: z.string().nullable().optional()
        .describe('Pass paging.next_page_cursor back verbatim. Omitted or null starts at the top of the feed.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount, LinkedinAccountSalesNavNotificationsResult),
    annotations: { title: 'Get my Sales Navigator alerts', ...RO },
  },
  {
    ...base,
    mount: 'linkedin.recruiter',
    name: 'get_linkedin_account_my_recruiter_seat',
    description:
      "This account's own LinkedIn Recruiter seat, contract, profile and entitlements (the talentMe read). NEEDS A RECRUITER SEAT on the account (422 recruiter_required otherwise). Every field can be null: the wire may omit any of them. owner_seat_id is the seat number the recruiter sync and thread tools dispatch with; the premium check stamps it onto the account itself (recruiter_seat_id), this read persists nothing. Call it to check can_send_paid_inmail and credits before send_linkedin_recruiter_message, or to see using_multiple_contracts. Spends one self_account_sync unit.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/get-my-recruiter-seat', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ sid: SID, ...usageMetaField }),
    outputSchema: McpActionResponse(LinkedinAccount, LinkedinAccountRecruiterSeatResult),
    annotations: { title: 'Get my Recruiter seat', ...RO },
  },
  {
    ...base,
    mount: 'linkedin.recruiter',
    name: 'get_linkedin_account_my_hiring_projects',
    description:
      "One page of this account's own LinkedIn Recruiter hiring projects, most recently accessed first, optionally filtered by a name keyword. NEEDS A RECRUITER SEAT (422 recruiter_required otherwise). The one recruiter list with an exact paging.total. Omit page_size to get the wire default of 10; pass paging.next_page_cursor back as `cursor` for the next page. Read-only, persists nothing, one self_account_sync unit.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/get-my-hiring-projects', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      keyword: z.string().max(200).optional().describe('Project-name search. Omit for every project.'),
      page_size: z.number().int().min(1).max(100).optional().describe('Rows per page, 1..100; the wire default is 10.'),
      cursor: z.string().max(64).optional().describe('Pass paging.next_page_cursor of the previous page back verbatim. Omit to start at the top.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount, LinkedinAccountHiringProjectsResult),
    annotations: { title: 'Get my Recruiter hiring projects', ...RO },
  },
  {
    ...base,
    mount: 'linkedin.recruiter',
    name: 'get_linkedin_account_my_recruiter_contracts',
    description:
      "The Recruiter contracts this account's member can act under (LinkedIn's contract chooser, wire get-recruiter-contract-options), with current_contract_id = the contract the account's seat is stamped under. NEEDS A RECRUITER SEAT on the account (422 recruiter_required otherwise). Read it when recruiter_status is set but recruiter_seat_id is null: a member on several contracts holds no seat until the browser is bound to one. The premium check does not bind one by itself: from the platform's browser this list answers LinkedIn 401 on every account so far, a live session included, and the refusal comes back verbatim as result.status failed without touching recruiter_status. The working way to a bound seat is the seat holder's Sign in to Recruiter: the cloud browser opens on Recruiter, LinkedIn shows its own contract chooser, and the confirmed start re-reads the seat. CORPORATE rows are Recruiter seats; the INDIVIDUAL row is a Job Posting contract on the personal account. Not gated on the Recruiter session clock.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/get-my-recruiter-contracts', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ sid: SID, ...usageMetaField }),
    outputSchema: McpActionResponse(LinkedinAccount, LinkedinAccountRecruiterContractsResult),
    annotations: { title: 'Get my Recruiter contracts', ...RO },
  },
  {
    ...base,
    mount: 'linkedin.recruiter',
    name: 'select_linkedin_account_recruiter_contract',
    description:
      "Bind the account's browser to ONE of the member's Recruiter contracts (the contract chooser's Select, wire select-recruiter-contract) and stamp the seat that comes with it. contract_id is the ts_contract NUMBER from get_linkedin_account_my_recruiter_contracts, never a urn. Pick a CORPORATE row: the wrong row binds the browser to the wrong inbox, and a member on several contracts is exactly who this is for; the premium check never binds one by itself. A seat in the answer marks recruiter_status active. 422 contract_not_offered lists the rows on offer in context.offered; 422 contract_not_selectable means the row lacks an urn the Select needs. On success recruiter_seat_id and recruiter_contract_id are stamped from LinkedIn's answer; when it carried no seat the browser is still bound and the next premium check with checks: ['recruiter'] stamps the pair. Switching contracts switches the Recruiter inbox the sync reads: a reset of recruiter_conversations after a switch is the operator's call.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/select-recruiter-contract', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,  // binds the browser to a contract and switches the Recruiter inbox the sync reads: consent first, like every other mutation of this mount
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      contract_id: z.string().regex(/^\d{1,32}$/).describe('The ts_contract number as get_linkedin_account_my_recruiter_contracts lists it, e.g. "437500276". Never a urn.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount, LinkedinAccountSelectRecruiterContractResult),
    annotations: { title: 'Select my Recruiter contract', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    ...base,
    name: 'edit_linkedin_account_my_profile',
    description: "Edit the connected account's OWN LinkedIn profile in one call: the intro card (name, headline, additional name, industry, location, the current position/education pins and their visibility, website, pronouns), the About section (`about`, `top_skills`), the profile photo (`photo`) and the background image (`background`). Send only what changes: the intro card is submitted whole (the LinkedIn wire replaces it) and read first, unless the call names first_name, last_name and headline all three; the About save is partial (an omitted field keeps its value, about: '' clears the text, top_skills: [] removes them all), each image replaces one picture. Every section is its own LinkedIn save, run in that order and reported under result.sections; a refused section stops the call and the error names failed_section and applied_sections. One call spends one edit_profile slot however many sections it saves. Positions (work experience) have their own tool, set_linkedin_account_my_position.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'PATCH', pathTemplate: '/api/linkedin-accounts/{sid}/my-profile', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'edit_profile',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      first_name: z.string().min(1).max(100).optional(),
      last_name: z.string().min(1).max(100).optional(),
      headline: z.string().min(1).max(220).optional().describe("LinkedIn's own cap is 220 characters."),
      additional_name: z.string().max(100).optional(),
      industry_id: z.string().regex(/^\d+$/).optional().describe("LinkedIn industry id, e.g. '96'."),
      location_geo_id: z.number().int().min(1).optional(),
      sub_location_geo_id: z.number().int().min(1).optional(),
      city_geo_id: z.string().regex(/^\d+$/).optional(),
      location: z.string().max(200).optional().describe('Display text for the location, e.g. Buenos Aires.'),
      postal_code: z.string().max(20).optional(),
      current_position_id: z.string().regex(/^\d+$/).optional(),
      current_education_id: z.string().regex(/^\d+$/).optional(),
      show_current_position: z.boolean().optional(),
      show_education: z.boolean().optional(),
      website: z.string().max(2048).optional(),
      website_label: z.string().max(100).optional(),
      custom_pronouns: z.string().max(50).optional(),
      about: z.string().max(2600).nullable().optional()
        .describe("The About section text (LinkedIn's cap is 2600). An empty string clears it; omit it to keep it."),
      top_skills: z.array(z.string().min(1).max(100)).max(5).optional()
        .describe('The up-to-5 top skills the About section shows, as skill names (LinkedIn\'s spelling) or ProfileSkill:<n> ids the previous save reported. An empty array removes them all; omit to keep them.'),
      photo: ProfileImageInput.optional()
        .describe('A new profile photo (avatar), replacing the current one. LinkedIn\'s own cap is 8 MB.'),
      background: ProfileImageInput.optional()
        .describe('A new background (cover) image, replacing the current one.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount, z.object({
      activity_log: z.object({}).passthrough().describe('The dispatch row (linkedin-account-activity-log) of the call\'s FIRST save: the intro card when it was edited (action_type edit_my_profile), else the first section\'s.'),
      updated_fields: z.array(z.string())
        .describe('The fields the caller asked to change, sections included (about, top_skills, photo, background). NOT a confirmation: LinkedIn answers a save with a bare ok and does not echo the saved profile.'),
      sections: z.record(z.object({
        activity_log: z.object({}).passthrough().describe('The section\'s own dispatch row: edit_my_profile, update_my_about, update_my_photo or update_my_background.'),
        message: z.string().nullable().optional().describe('The toast LinkedIn showed on the save, when it showed one.'),
        previous_about: z.string().nullable().optional().describe('About only: the text before the save.'),
        previous_top_skills: z.array(z.object({ id: z.string(), name: z.string() })).optional().describe('About only: the top skills before the save, with the ProfileSkill ids a later call can pass.'),
        profile_skills_suggested: z.array(z.string()).optional().describe('About only: profile skills that are not top skills yet, by name, as the form suggests them.'),
        original_asset_urn: z.string().nullable().optional().describe('photo / background only: the digitalmediaAsset urn of the full-size original.'),
        display_asset_urn: z.string().nullable().optional().describe('photo / background only: the digitalmediaAsset urn of the displayed crop.'),
      }).passthrough()).describe('One entry per section saved, in save order: intro_card, about, photo, background.'),
    }).passthrough()),
    annotations: { title: 'Edit my profile', ...DANGER },
  },
  {
    ...base,
    name: 'set_linkedin_account_my_position',
    description:
      "Add, edit or remove ONE position (work experience entry) on the connected account's OWN LinkedIn profile. No position_id = add (title, company_name and start_date required, end_date unless is_current). position_id = edit: send only the fields that change, the backend reads the position's form first and submits it whole (the LinkedIn wire replaces the form); is_current: true drops the end date, an end_date ends a current position. position_id + delete: true = remove it (the backend reads the form and mirrors it into the delete, as LinkedIn's own editor does). position_id is the numeric id each entry carries on the account's own experience list (enrich_linkedin_person_experience on its own profile, or the add's answer). Company, geo and employment-type ids are LinkedIn's own numeric ids; without them the company is free text and the location display text only. Spends one edit_profile slot per call.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/my-position', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'edit_profile',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      position_id: z.string().regex(/^\d+$/).optional().describe('The position to edit or remove. Omit to add a new one.'),
      delete: z.boolean().optional().describe('With position_id: remove the position instead of editing it.'),
      title: z.string().min(1).max(100).optional().describe('Required on an add. LinkedIn\'s cap is 100.'),
      company_name: z.string().min(1).max(100).optional().describe('Required on an add. Free text unless company_id names a LinkedIn company.'),
      company_id: z.string().regex(/^\d+$/).optional().describe('LinkedIn\'s numeric company id (lookup_linkedin_param_id with type company gives it).'),
      employment_type_id: z.string().regex(/^\d+$/).optional().describe('The form\'s employment type code: 12 Full-time, 11 Part-time, 3 Self-employed, 20 Freelance, 2 Contract, 18 Internship, 19 Apprenticeship, 21 Seasonal.'),
      start_date: PositionDate.optional().describe('Required on an add.'),
      end_date: PositionDate.nullable().optional().describe('Required on an add unless is_current is true.'),
      is_current: z.boolean().optional().describe('The position is ongoing: no end date.'),
      end_current_position_ids: z.array(z.string().regex(/^\d+$/)).optional().describe('Other current positions to end when this one becomes current.'),
      location: z.string().max(200).nullable().optional().describe('The location as displayed, e.g. Buenos Aires, Argentina.'),
      geo_location_id: z.string().regex(/^\d+$/).optional().describe('LinkedIn\'s numeric geo id for the location.'),
      location_type: z.enum(['on_site', 'remote', 'hybrid']).optional(),
      description: z.string().max(2000).nullable().optional().describe('LinkedIn\'s cap is 2000.'),
      skills: z.array(z.string().min(1).max(100)).optional().describe('Skill names, or ProfileSkill:<n> ids the position read reports.'),
      allow_profile_edit_broadcasts: z.boolean().optional().describe('Tell the network about the change (LinkedIn\'s "notify network" toggle). Default false.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount, z.object({
      activity_log: z.object({}).passthrough().describe('The write\'s dispatch row: add_my_position, update_my_position or delete_my_position (an edit or a delete reads the form first, on its own row).'),
      action: z.string().describe('added, updated or deleted: the branch the body picked.'),
      position_id: z.string().nullable().describe('The position\'s numeric id: yours on an edit or a delete, the new one on an add (null when LinkedIn named none; read the experience list then).'),
      position: z.object({}).passthrough().nullable().describe('On an edit or a delete: the position\'s form as read BEFORE the change (every field, the dropdown tables, other_current_positions). Null on an add.'),
      ok: z.boolean().describe('LinkedIn took the save: 2xx, no errors, no error toast.'),
      message: z.string().nullable().describe('The toast LinkedIn showed, when it showed one.'),
      position_id_source: z.string().nullable().describe("On an add: where position_id came from, 'response' (LinkedIn named it) or 'experience_diff' (the one id the experience list gained); null otherwise."),
    }).passthrough()),
    annotations: { title: 'Set my position', ...DANGER },
  },
  {
    ...base,
    name: 'get_linkedin_account_my_services',
    description:
      "Read the connected account's OWN LinkedIn services page (\"Providing services\") as its edit form: status (ACTIVE or UNPUBLISHED), description, the offered services with their standardized-skill ids, the location and messaging flags, review visibility, pricing, the currencies LinkedIn offers and the 16 top-level service categories (valid service ids, though sub-skills exist too: lookup_linkedin_param_id with type service_category finds them by name). result.page is null when the account has no page. The public page of any member is enrich_linkedin_person_services; this is the owner's view, read live.",
    toolClass: 'trivial',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/get-my-services', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'self_account_sync',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ sid: SID, ...usageMetaField }),
    outputSchema: McpActionResponse(LinkedinAccount, z.object({
      status: z.string().describe('Plugin dispatch status for this read.'),
      page: z.object({
        page_id: z.string().describe("The page's NUMERIC id (the form's), not the vanity slug an unpublish takes."),
        status: z.string().describe('ACTIVE (published) or UNPUBLISHED as LinkedIn answers it.'),
        description: z.string(),
        services_offered: z.array(z.object({ id: z.string(), name: z.string() })),
        location_profile: z.boolean(),
        location_remote: z.boolean(),
        location_label: z.string().nullable(),
        open_messaging: z.boolean(),
        review_visibility: z.boolean().nullable().describe('null while the page is unpublished: the form drops the element.'),
        pricing: z.object({ kind: z.string(), currency: z.string().nullable(), amount: z.number().nullable() }).passthrough(),
        available_currencies: z.array(z.string()),
        top_level_services: z.array(z.object({ id: z.string(), name: z.string() })),
      }).passthrough().nullable().describe('The form, or null when the account has no services page.'),
    }).passthrough()),
    annotations: { title: 'Get my services page', ...RO },
  },
  {
    ...base,
    name: 'set_linkedin_account_my_services',
    description:
      "Create, update, republish or unpublish the connected account's OWN LinkedIn services page (\"Providing services\"): one tool, the page's state picks the LinkedIn action. No page yet: description and services (1..10 standardized-skill ids; get_linkedin_account_my_services lists the 16 top-level ones) are required and the page is created live with LinkedIn's onboarding defaults for what you omit. A page exists: send only what changes, the rest keeps its stored value; a page that was unpublished comes back on the profile with any save, and republish: true with no field does just that (LinkedIn has no publish action). unpublish: true takes the page down (page_slug optional; the platform resolves it while the page is still published). pricing is {kind: contact} or {kind: starting_at, currency, amount}; at least one of location_profile / location_remote must stay true. Spends one edit_profile slot.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/my-services', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'edit_profile',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      unpublish: z.boolean().optional().describe('Take the page down. Nothing else travels with it.'),
      republish: z.boolean().optional().describe('Put an unpublished page back on the profile without changing it.'),
      page_slug: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/).optional().describe('With unpublish: the page slug (the tail of /services/page/<slug>) when you have it; needed once the page is already unpublished.'),
      description: z.string().max(500).optional().describe('Required for a new page. LinkedIn\'s cap is 500.'),
      services: z.array(z.union([z.string().regex(/^\d+$/), z.object({ id: z.string().regex(/^\d+$/), name: z.string().min(1).optional() })])).min(1).max(10).optional()
        .describe('1..10 standardized-skill ids (e.g. 220 Consulting, 71 Accounting), no id twice. Required for a new page. On an existing page an id may come with its name.'),
      location_profile: z.boolean().optional().describe('Offer the services at the profile\'s own location.'),
      location_remote: z.boolean().optional().describe('Offer them remotely.'),
      open_messaging: z.boolean().optional().describe('Let members outside the network message the account for free.'),
      review_visibility: z.boolean().optional().describe('Show ratings and reviews to all members.'),
      pricing: z.object({
        kind: z.enum(['contact', 'starting_at']),
        currency: z.string().regex(/^[A-Z]{3}$/).optional().describe('ISO 4217, one of the read\'s available_currencies; with starting_at.'),
        amount: z.number().int().min(1).optional().describe('The hourly rate in whole units; with starting_at.'),
      }).optional(),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount, z.object({
      activity_log: z.object({}).passthrough().describe('The write\'s dispatch row: create_my_services, update_my_services or unpublish_my_services (the form read before it has its own row).'),
      action: z.string().describe('created, updated, republished or unpublished.'),
      page: z.object({}).passthrough().nullable().describe('The page\'s form as read BEFORE the write; null when there was no page.'),
      page_url: z.string().nullable().describe('What the save answered: the page on a plain update, the marketplace inbox on a republish; null on a create and an unpublish.'),
      page_id: z.string().nullable().describe('The page\'s vanity slug out of page_url, what an unpublish takes; null when the answer carried none.'),
      share_text: z.string().nullable().describe('The share-box text LinkedIn pre-fills after a save, when it offers one.'),
      ok: z.boolean(),
      message: z.string().nullable().describe('The toast of the onboarding create, when LinkedIn showed one.'),
      published: z.boolean().describe('The page was unpublished and this call put it back.'),
    }).passthrough()),
    annotations: { title: 'Set my services page', ...DANGER },
  },
  {
    ...base,
    name: 'endorse_linkedin_account_skill',
    description:
      'Endorse a target person\'s skills from this account (warm-up / engagement action). Outward action on LinkedIn.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/endorse-skill', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'endorse_skills',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      target: Target,
      skills_count: z.number().int().min(1).max(10).optional().describe('How many skills to endorse (1..10, default 1).'),
      client_reference: ENDORSE_CLIENT_REFERENCE,
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount),
    annotations: { title: 'Endorse skills', ...DANGER },
  },
  // The explicit-skill endorse pair (backend 2026-09-02, matrix rows 111 / 112).
  // Same package as the auto-pick endorse above (the routes live under
  // /api/linkedin-accounts/{sid}/), but MOUNTED on linkedin.content, not
  // linkedin.accounts: the accounts mount sits exactly on its 25-tool default
  // with a standing note that the next tool has to be argued for, and these
  // two are engagement writes (can_act_linkedin_engagements, the react /
  // comment permission) that read naturally next to react / unreact. The
  // mount override here is informational; the binding is the selectors in
  // apps/worker/src/mounts.config.ts (exclude on accounts, tool on content).
  // Moving them back is a two-line change there plus this field.
  {
    ...base,
    mount: 'linkedin.content',
    name: 'endorse_linkedin_account_skill_by_id',
    description:
      "Endorse ONE explicit skill on a 1st-degree connection as this account (wire endorse-skill, ?action=endorse). Unlike endorse_linkedin_account_skill there is no discovery read and no auto-pick: you supply skill_id, exactly one dispatch. Take it from the enrichment person-skills read, which carries one on every skill the reading account may endorse, an unendorsed one included. Requires a 1st-degree connection (409 not_connected). Spends the endorse_skills bucket (30/day, paced; the undo waits only 2 s, so an endorse and its undo fit back to back). Returns the echoed skill urn, endorsed_by_viewer (true after endorse) and the global endorsement_count, plus the activity-log row. Re-endorsing is a LinkedIn-side no-op; undo with unendorse_linkedin_account_skill.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/endorse-skill-by-id', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'endorse_skills',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      target: Target,
      skill_id: z.string().min(1).max(64).describe('The skill id from a person-skills read (a numeric string on every proven id; LinkedIn owns the namespace).'),
      client_reference: ENDORSE_CLIENT_REFERENCE,
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount, SkillVerbResult),
    annotations: { title: 'Endorse skill by id', ...DANGER },
  },
  {
    ...base,
    mount: 'linkedin.content',
    name: 'unendorse_linkedin_account_skill',
    description:
      "Retract ONE skill endorsement this account holds on a 1st-degree connection (wire unendorse-skill, ?action=unendorse): the undo of endorse_linkedin_account_skill / endorse_linkedin_account_skill_by_id, addressed by the same skill_id. Spends the SAME endorse_skills bucket as the endorse it reverses (verb-pair rule; an undo is paced 2 s, not the bucket delay, so a do/undo pair fits back to back). Returns the echoed skill urn, endorsed_by_viewer (false after unendorse) and the global endorsement_count, plus the activity-log row. Retracting the LAST endorsement of a skill drops its person-skills count; its skill_id stays for an account that may endorse it. Retracting one this account never made is unverified on the wire.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/unendorse-skill', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'endorse_skills',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      target: Target,
      skill_id: z.string().min(1).max(64).describe('The skill id this account endorsed (from a person-skills read, or the skill_id the endorse answered).'),
      client_reference: ENDORSE_CLIENT_REFERENCE,
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount, SkillVerbResult),
    annotations: { title: 'Unendorse skill', ...DANGER },
  },
  {
    ...base,
    name: 'visit_linkedin_account_profile',
    description: 'Visit a target person\'s profile from this account (warm-up / signal action). Outward action on LinkedIn.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/visit-profile', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'visit_profiles',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({ sid: SID, target: Target, ...usageMetaField }),
    outputSchema: McpActionResponse(LinkedinAccount),
    annotations: { title: 'Visit profile', ...DANGER },
  },
  {
    ...base,
    mount: 'linkedin.network',
    name: 'invite_linkedin_members_to_event',
    description:
      "Invite up to 25 members to a LinkedIn event, in ONE call: one invitation batch from the account's open LinkedIn tab, one browser round and one networking_general unit (40 a day, 180 s apart; 429 on saturation). event_ln_id is the digits of the event urn, the event_ln_id of a search_linkedin_events row (the number in /events/<id>/). A target is a member id (ln_id, preferred) or a nickname; a nickname alone costs one profile read first, and a Sales Navigator id is not an address here. LinkedIn decides who may invite and who may be invited: a member inviting 1st-degree connections to a public event it does not organize went through live, as LinkedIn's own Invite button allows. The answer is one flag for the batch; a false is 409 event_invite_rejected with the ids sent, without saying which member was refused or whether the others landed. A member already invited counts as success, one who already accepted is skipped. Writes nothing locally.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/invite-to-event', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'networking_general',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      event_ln_id: z.string().regex(/^[0-9]{1,32}$/)
        .describe("The event's numeric id: the digits of urn:li:fsd_professionalEvent:<id>, the event_ln_id of a search_linkedin_events row, the number in https://www.linkedin.com/events/<id>/ ."),
      targets: z.array(EventInviteTarget).min(1).max(25)
        .describe('1 to 25 people, one batch. A member named twice is sent once.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount, EventInviteResult),
    annotations: { title: 'Invite members to event', ...DANGER_IDEM },
  },
  {
    ...base,
    mount: 'linkedin.network',
    name: 'request_join_linkedin_group',
    description: 'Request membership in one LinkedIn group as the selected account. Pass the group_ln_id from scrape_linkedin_search_groups. Returns requested when approval is pending or joined when the account becomes a member immediately. ' + groupOutcomeAdvice,
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/request-join-group', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'networking_general',
    massAction: false,
    scheduleRequired: false,
    ...groupMembershipContract('request-join-group', 'request_join_group',
      z.enum(['requested', 'joined']).describe('requested means approval is pending. joined means the account became a member immediately.')),
    annotations: { title: 'Request to join a LinkedIn group', ...DANGER },
  },
  {
    ...base,
    mount: 'linkedin.groups',
    name: 'leave_linkedin_group',
    description: 'Leave one LinkedIn group as the selected account. Pass the group_ln_id from scrape_linkedin_search_groups. Returns left when LinkedIn confirms the account is a former member. ' + groupOutcomeAdvice,
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/leave-group', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'networking_general',
    massAction: false,
    scheduleRequired: false,
    ...groupMembershipContract('leave-group', 'leave_group', z.literal('left').describe('LinkedIn confirmed the account is a former member of the group.')),
    annotations: { title: 'Leave a LinkedIn group', ...DANGER },
  },
  {
    ...base,
    mount: 'linkedin.groups',
    name: 'get_linkedin_group_members',
    description: 'Read one page of owners, managers and members visible to the selected account. Requires can_act_linkedin_searches. Pass the numeric group_ln_id from group search. Continue with result.members.paging.next_page_cursor until it is absent.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/get-group-members', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'scraping',
    massAction: false,
    scheduleRequired: false,
    inputSchema: GroupMembersPageInput.extend({
      query: z.string().nullable().optional().describe('Search members by name. Keep the same query when following a cursor.'),
    }),
    outputSchema: GroupMembersOutput,
    annotations: { title: 'Get LinkedIn group members', ...RO },
  },
  {
    ...base,
    mount: 'linkedin.groups',
    name: 'get_my_linkedin_group_connections',
    description: 'Read one page of the selected account\'s first-degree connections who belong to the group. Requires can_act_linkedin_searches. Pass the numeric group_ln_id from group search. Continue with result.members.paging.next_page_cursor until it is absent.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/get-my-group-connections', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    pacedBucket: 'scraping',
    massAction: false,
    scheduleRequired: false,
    inputSchema: GroupMembersPageInput,
    outputSchema: GroupMembersOutput,
    annotations: { title: 'Get my connections in a LinkedIn group', ...RO },
  },
  {
    ...base,
    mount: 'linkedin.groups',
    name: 'withdraw_linkedin_group_request',
    description: 'Withdraw a pending request to join one LinkedIn group as the selected account. Pass the group_ln_id from scrape_linkedin_search_groups. Returns withdrawn when LinkedIn confirms the request was withdrawn. ' + groupOutcomeAdvice,
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/withdraw-group-request', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'networking_general',
    massAction: false,
    scheduleRequired: false,
    ...groupMembershipContract('withdraw-group-request', 'withdraw_group_request', z.literal('withdrawn').describe('LinkedIn confirmed the pending request was withdrawn.')),
    annotations: { title: 'Withdraw a LinkedIn group request', ...DANGER },
  },
  {
    ...base,
    mount: 'linkedin.groups',
    name: 'invite_linkedin_members_to_group',
    description: 'Invite 1 to 25 first-degree connections to a LinkedIn group as the selected account. Pass the numeric group_ln_id and one identifier per target. The member IDs are resolved and deduplicated before one invitation batch spends one networking_general unit. The response includes the group, the IDs sent and the activity log. A partial refusal returns 409 group_invite_rejected. ' + groupInviteAdvice,
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/invite-to-group', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'networking_general',
    massAction: false,
    scheduleRequired: false,
    inputSchema: GroupInviteInput,
    outputSchema: GroupInviteOutput,
    writeReceipt: {
      advice: groupInviteAdvice,
      matches(envelope, args, traceId) {
        const receipt = GroupInviteReceipt.safeParse(envelope);
        const input = GroupInviteInput.safeParse(args);
        if (!receipt.success || !input.success || receipt.data.meta.trace_id !== traceId || receipt.data.item.sid !== input.data.sid
          || receipt.data.result.group_ln_id !== input.data.group_ln_id) return false;
        const { profile_ids, targets_resolved_via } = receipt.data.result;
        const { targets } = input.data;
        const received = new Set(profile_ids);
        if (targets_resolved_via.length !== targets.length || received.size !== profile_ids.length) return false;

        // The resolver keeps a supplied Voyager ID. A nickname or another surface can resolve to the same member.
        const directIds = targets.map(groupInviteDirectProfileId);
        const known = new Set(directIds.filter((id): id is string => id !== undefined));
        const unresolvedCount = directIds.filter(id => id === undefined).length;
        return received.size <= known.size + unresolvedCount && [...known].every(id => received.has(id));
      },
    },
    annotations: { title: 'Invite connections to a LinkedIn group', ...DANGER },
  },
  {
    ...base,
    mount: 'linkedin.network',
    name: 'invite_linkedin_members_to_follow_company',
    description:
      "Invite up to 25 members to follow a LinkedIn company page this account administers, in ONE call: the page's own \"Invite connections\", one invitation batch from the account's open LinkedIn tab, one browser round and one networking_general unit (40 a day, 180 s apart; 429 on saturation). company_ln_id is the page's numeric id, the digits of urn:li:fsd_company:<id> (the number in /company/<id>/). A target is a member id (ln_id, preferred) or a nickname; a nickname alone costs one profile read first, and a Sales Navigator id is not an address here. LinkedIn decides who may invite and be invited: the account must administer the page, it offers 1st-degree connections, and each page has a monthly budget of invitation credits (one comes back when the invitation is accepted). The answer is one flag for the batch; a false is 409 company_follow_invite_rejected with the ids sent, without saying which member was refused. A member already invited counts as success. Writes nothing locally.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/invite-to-follow-company', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'networking_general',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      company_ln_id: z.string().max(2048)
        .describe("The page, by its numeric id in any spelling (the digits, urn:li:fsd_company:<id>, https://www.linkedin.com/company/<id>/, the company_ln_id a company read answers), or by its page link or slug when a company read of your workspace or our shared corpus already knows the page's id. No page is read for an invitation: one nobody knows is 422 company_not_readable, pass the id."),
      targets: z.array(CompanyFollowInviteTarget).min(1).max(25)
        .describe('1 to 25 people, one batch. A member named twice is sent once.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount, CompanyFollowInviteResult),
    annotations: { title: 'Invite members to follow company page', ...DANGER_IDEM },
  },
  {
    ...base,
    name: 'follow_linkedin_member',
    description:
      "Follow a LinkedIn member as this account, so their posts reach its feed. One-way and needs no relationship: you can follow anyone whose profile allows it, connected or not, which makes it a common warmup step before a connection request. IDEMPOTENT: following someone this account already follows returns 200 with the same terminal state, so a repeat is a success, not an error. The wire cannot tell a fresh follow from a repeat, so read get_linkedin_account_my_following first if you need that answer; either way the call spends one networking_general unit (40 a day, 180 s apart). Pass target.nickname whenever you know it, even alongside ln_id: with both the action is ONE LinkedIn request, with the URN alone two (the slug is read first). Identity-bound: linkedin_account_sid REQUIRED, 429 on saturation. Writes nothing locally; the follow list catches up on the next get_linkedin_account_my_following refresh.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-followings/follow' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'networking_general',
    massAction: false,
    stepEligible: true,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_account_sid: FOLLOWING_ACCOUNT_SID,
      target: FollowTarget,
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount, FollowResult),
    annotations: { title: 'Follow LinkedIn member', ...DANGER_IDEM },
  },
  {
    ...base,
    name: 'unfollow_linkedin_member',
    description:
      "Stop following a LinkedIn member as this account, the inverse of follow_linkedin_member. NOT a disconnect: it leaves a 1st-degree connection intact and only stops that member's posts reaching the feed, so it is how you mute someone you still want to stay connected to. Severing the relationship is remove_linkedin_connection. IDEMPOTENT: unfollowing someone this account does not follow returns 200 with the same terminal state, so a repeat is a success, not an error, and it still spends one networking_general unit (40 a day, 180 s apart). Pass target.nickname whenever you know it, even alongside ln_id: with both the action is ONE LinkedIn request, with the URN alone two (the slug is read first). Identity-bound: linkedin_account_sid REQUIRED, 429 on saturation. Deletes nothing locally; the follow list catches up on the next get_linkedin_account_my_following refresh.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-followings/unfollow' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    pacedBucket: 'networking_general',
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      linkedin_account_sid: FOLLOWING_ACCOUNT_SID,
      target: FollowTarget,
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount, UnfollowResult),
    annotations: { title: 'Unfollow LinkedIn member', ...DANGER_IDEM },
  },
  {
    ...base,
    name: 'reset_linkedin_account_sync',
    // The first 160 characters are all a lite tool listing shows, so the cost comes
    // first (2026-12-02): an agent that resets an account has to read that the
    // account stops sending, and for about how long, before it calls.
    description:
      "Reset sync tracks of an account. Nothing is sent from the account until the re-read finishes: minutes for a small inbox, a day or more for a large one. It deletes the stored rows of each track and reads them again from zero within the account's daily read budget, going on the next day when a day's reads are used. ASYNC: result.initial_sync carries the sync's state and estimated end; then wait for the linkedin-accounts.initial-sync-done webhook or read the account with include initial_sync.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/reset-sync', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action_async',
    availability: 'ga',
    dangerous: true,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      types: z.array(z.enum([
        'connections',
        'connection_requests',
        'connection_invitations',
        'conversations',
        'sales_navigator_conversations',
        'recruiter_conversations',
      ])).min(1).describe('Sync tracks to reset (LinkedinAccountResetSyncTypeEnum values).'),
      ...usageMetaField,
    }),
    outputSchema: McpAsyncActionResponse(LinkedinAccount, LinkedinAccountResetSyncResult).extend({
      pending: z.array(LinkedinAccountResetSyncPendingRef),
    }),
    annotations: { title: 'Reset account sync', ...DANGER },
  },
  {
    ...base,
    name: 'update_linkedin_account_sync_config',
    description:
      "Set the account's weekly sync schedule: the timezone, the allowed per-weekday time windows, and per-track interval entries, each its track's floor or longer (15 minutes for an inbox, which is real-time mode: the browser stays awake inside the window; an hour for the rest; one below the floor is refused with 422). Replaces the stored sync_config wholesale (send the full desired config, not a delta). Returns the updated account. SINGLE account: to reschedule a fleet, author a mass action on /mcp/orchestration/mass-actions with the step `linkedin-accounts.update-sync-config` (scope objects) so the whole change rides ONE approval.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/update-sync-config', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    stepEligible: true,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      sync_config: z.object({
        timezone: z.string().describe('IANA timezone (e.g. Europe/Amsterdam) the windows/entries are evaluated in.'),
        window: z.array(z.object({
          day_of_week: z.number().int().min(1).max(7).describe('ISO weekday: 1=Mon … 7=Sun.'),
          start_minute: z.number().int().min(0).max(1439).describe('Window start, minutes from local midnight (0..1439).'),
          end_minute: z.number().int().min(1).max(1440).describe('Window end, minutes from local midnight (1..1440); must be after start_minute.'),
        })).optional().describe('Allowed sync hours per weekday. Omit it, or send an empty list, to sync around the clock; an empty window never means off.'),
        entries: z.object({
          connections: SyncTrackInterval('connections'),
          conversations: SyncTrackInterval('conversations'),
          sales_navigator_conversations: SyncTrackInterval('sales_navigator_conversations'),
          recruiter_conversations: SyncTrackInterval('recruiter_conversations'),
          connection_requests: SyncTrackInterval('connection_requests'),
          connection_invitations: SyncTrackInterval('connection_invitations'),
          premium_check: SyncTrackInterval('premium_check'),
          snapshot_check: SyncTrackInterval('snapshot_check'),
          followers: SyncTrackInterval('followers'),
        }).partial().optional().describe('Per-track interval overrides in minutes, keyed by sync track; a track left out syncs at its default (connections and conversations 180, sales_navigator_conversations and recruiter_conversations 120, premium_check 360, connection_requests and connection_invitations 720, snapshot_check 1320, followers 1440). Each track has a floor the worker never syncs sooner than, and an entry below it is refused with 422 interval_below_platform_floor: 15 for the three inboxes, 60 for connections, connection_requests, connection_invitations, premium_check and followers, 1320 for snapshot_check. An inbox at 15 is real-time mode: the browser of the account stays awake for as long as its sync window is open, so on a paid plan new messages arrive through the realtime push (linkedin-messages.received) in seconds and the pass every 15 minutes is the net under it; at any longer interval the browser rests between passes. The free plan floors every track at a day.'),
      }).describe('Weekly sync schedule for the account (replaces the stored config wholesale).'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount),
    annotations: { title: 'Update account sync config', ...ACT },
  },
  // The account-wide smart-limit switch (2026-09-10, Eugene: "they are either
  // on or off"). ONE boolean per account, every bucket at once; the per-row
  // toggle that update_linkedin_account_smart_limit used to carry is gone,
  // because sixteen flags let one bucket run by hand while the account read
  // "protected". Dangerous: OFF removes the warmup's ban protection, so the
  // preview / confirm step stands between the agent and the flip.
  {
    ...base,
    name: 'set_linkedin_account_smart_limits',
    description:
      'Switch smart-limit governance on or off for the WHOLE account, every bucket at once (no per-bucket toggle). ' +
      'The switch remembers nothing: a real flip in EITHER direction first resets every limit row to the platform defaults (daily_limit = the bucket\'s platform max, delay_in_seconds = the flat default, target_limit = the platform default, hold cleared). ' +
      'ON: the warmup then sets every row\'s daily_limit / delay_in_seconds (re-derived from the latest snapshot) and update_linkedin_account_smart_limit refuses those fields with 409 smart_limits_governed; target_limit and learning_enabled stay yours. The seeded target_limit is a target the warmup climbs toward, never a limit somebody set. ' +
      'OFF: every cap runs exactly as typed and the account loses the warmup ban protection: say so first, read the rows\' recommended_* before typing caps. ' +
      'Idempotent. SINGLE account: a fleet is a mass action with step linkedin-accounts.set-smart-limits (scope objects, args {enabled}), run BEFORE a limit-row run on the same senders.',
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/linkedin-accounts/{sid}/set-smart-limits', sidParam: 'sid' },
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: true,
    stepEligible: true,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      enabled: z.boolean().describe('true = the warmup governs every bucket (protection on); false = the caps run as typed (protection off).'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(LinkedinAccount),
    annotations: { title: 'Set account smart limits', ...DANGER_IDEM },
  },
  // The narrow label verb. It was `update_linkedin_account` until 2026-08-27,
  // when the second field it carried (`display_name`) was dropped from the
  // account row for good: it was honoured on a few tenant read sites, ignored on
  // every sender-facing one, and the same account answered to two names
  // depending on which screen asked. What is left is one field, so the tool is
  // named for it rather than for the row. `label` is `present` on the backend
  // FormRequest, which is why it is required here: with one editable field, an
  // absent key is a caller asking for nothing, and a schema error naming the
  // field beats a 422 the agent has to guess the cause of.
  {
    ...base,
    name: 'set_linkedin_account_label',
    description:
      "Set the private operator tag on one sender. `label` is team-authored free text (pod, campaign, owner) stored on the account row and visible only inside the owning workspace: LinkedIn never sees it and no recipient sees it. It is not the sender's name, which is LinkedIn's own (full_name) and is not editable by any tool. Send label to replace the tag, null to clear it; the key is required, so an empty call is a schema error. Filter on it with search_linkedin_accounts filter.label.",
    toolClass: 'typical',
    route: { service: 'linkedin', method: 'PATCH', pathTemplate: '/api/linkedin-accounts/{sid}', sidParam: 'sid' },
    operation: 'update',
    envelope: 'update',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      sid: SID,
      label: z.string().max(255).nullable().describe("The owning team's private tag on the sender; null clears it. Required: send the field on every call."),
      ...usageMetaField,
    }),
    outputSchema: McpUpdateResponse(LinkedinAccount),
    annotations: { title: 'Set account label', ...ACT },
  },
];
