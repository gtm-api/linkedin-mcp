import type { MountConfig } from '@gtm/mcp-runtime';

// The pluggable tool-surface seam. Each entry is a mounted MCP endpoint built
// from the shared registry. The default budget is 25 tools; a mount may declare
// its own `maxTools` when the product decides that surface is worth more (see
// /mcp/linkedin/messaging below). Full LinkedIn coverage; see PACKAGES.md.
const p = (entity: string) => ({ kind: 'package' as const, id: `mcp.linkedin/${entity}` });
const pid = (entity: string) => ({ kind: 'package' as const, id: `mcp.id/${entity}` });
const por = (entity: string) => ({ kind: 'package' as const, id: `mcp.orchestration/${entity}` });
const pem = (entity: string) => ({ kind: 'package' as const, id: `mcp.email/${entity}` });
const pcal = (entity: string) => ({ kind: 'package' as const, id: `mcp.calendars/${entity}` });

// What every email mount says about the server field. A workspace may own
// several email servers, each its own deployment with its own mailboxes and
// data, behind one public prefix; a call names its server in `email_box_sid`
// (the runtime sends it as the Email-Box-SID header the gateway routes on), and
// a call that names none lands on the workspace's primary server. Said once per
// mount, because a client mounts one URL and reads that mount's instructions.
const EMAIL_SERVER_NOTE =
  ' Every tool takes an optional email_box_sid, the email server the call is for: a workspace may own several, each with its own mailboxes and data, and search_email_boxes lists them. Left out, the call goes to the primary server. A sid belongs to the server that answered it, so pass the same email_box_sid with it: on another server it reads as not found. 409 email_box_not_ready: the workspace has no server serving yet.';
// What both orchestration mounts say about a caller narrowed to some accounts.
// gtm.service.orchestration serves none (the founder's ruling of 2026-11-19): a
// run names its sending account inside its plan, or none at all, and a webhook
// with no account filter receives every account's events, so the service cannot
// hold the slice and refuses the whole surface, whatever the caller holds. Said
// once per mount: several tool descriptions there sit at the description budget.
const ACCOUNT_LIMIT_NOTE =
  ' Not available to a key, a member or an app acting for a member whose access is limited to selected accounts: every tool here answers 403 account_slice_not_served for such a caller, whatever permissions it holds. Use a key or a member that is not limited, or ask a workspace admin to lift the limit.';
// The registry of servers is gtm.service.id's (mcp.id/email_boxes, mounted on
// /mcp/id/billing with the verbs that buy and resize one). Its read rides on
// every email mount too, so a client that mounted one of them can name a server.
const emailBoxes = { kind: 'tool' as const, name: 'search_email_boxes' };
// id's mailbox directory (mcp.id/email_account_directory): every mailbox of the workspace in
// one read, across its servers, each with the email_box_sid of the server that holds it. It
// rides on the mounts whose tools name a mailbox; infrastructure names servers, applications
// and domains, and goes without it.
const emailAccountDirectory = { kind: 'tool' as const, name: 'search_email_account_directory' };

export const MOUNTS: MountConfig[] = [
  {
    path: '/mcp/linkedin/accounts',
    name: 'gtm-linkedin-accounts',
    instructions:
      'GTM LinkedIn account management & pacing. Find an account sid with search_linkedin_accounts, then call account-scoped tools by sid (checks, self-profile reads, endorse/visit, reset-sync, smart-limits). "NOT SHIPPED YET" tools return not_implemented, so do not retry.',
    selectors: [
      p('linkedin_accounts'),
      p('linkedin_account_smart_limits'),
      // The explicit-skill endorse pair (backend 2026-09-02) is declared in the
      // linkedin_accounts package (its routes are /api/linkedin-accounts/{sid}/*)
      // but RIDES ON /mcp/linkedin/content: this mount sits exactly on the
      // default 25 with no headroom, and the pair is an engagement write
      // (can_act_linkedin_engagements, the react / comment permission). The
      // exclusion here and the tool selectors on the content mount are the
      // whole binding; the tools' own `mount` field says the same thing.
      { kind: 'exclude', name: 'endorse_linkedin_account_skill_by_id' },
      { kind: 'exclude', name: 'unendorse_linkedin_account_skill' },
      // The two Recruiter (talent) self reads (2026-09-03) ride on
      // /mcp/linkedin/recruiter with the rest of the recruiter inbox, for the
      // same no-headroom reason; the tools' own `mount` field says so.
      { kind: 'exclude', name: 'get_linkedin_account_my_recruiter_seat' },
      { kind: 'exclude', name: 'get_linkedin_account_my_hiring_projects' },
      // The Recruiter contract chooser pair (2026-09-15) rides with them.
      { kind: 'exclude', name: 'get_linkedin_account_my_recruiter_contracts' },
      { kind: 'exclude', name: 'select_linkedin_account_recruiter_contract' },
      // The event invitation batch (2026-10-08) rides on /mcp/linkedin/network
      // with the invitation verbs it is gated with (can_act_linkedin_connections):
      // this mount sits at 29 of its 29, and an agent inviting connections to an
      // event is doing network work, not account administration.
      { kind: 'exclude', name: 'invite_linkedin_members_to_event' },
      // The page-follow invitation batch (2026-11-04) rides with it, for the
      // same reasons: the same wire, the same permission, network work.
      { kind: 'exclude', name: 'invite_linkedin_members_to_follow_company' },
      { kind: 'exclude', name: 'request_join_linkedin_group' },
      { kind: 'exclude', name: 'leave_linkedin_group' },
      { kind: 'exclude', name: 'get_linkedin_group_members' },
      { kind: 'exclude', name: 'get_my_linkedin_group_connections' },
      { kind: 'exclude', name: 'invite_linkedin_members_to_group' },
      { kind: 'exclude', name: 'withdraw_linkedin_group_request' },
      // The delete of an account whose browser is already gone (2026-12-10) rides
      // on /mcp/linkedin/browsers beside delete_antidetect_browser: it is the
      // account half of that delete, under its permission, and this mount is at
      // its cap. The tool's own `mount` field says the same thing.
      { kind: 'exclude', name: 'delete_linkedin_account' },
    ],
    // 26 -> 29 on 2026-09-22: set_linkedin_account_my_position (the About
    // section and the two profile images ride edit_linkedin_account_my_profile,
    // no tool of their own), and the own services page as a read and one write
    // (get_/set_linkedin_account_my_services).
    maxTools: 29,
    // 26 since 2026-09-10: the account-wide smart-limit switch
    // (set_linkedin_account_smart_limits) is the 26th tool on this mount. It
    // replaces a FIELD that update_linkedin_account_smart_limit used to carry
    // (the per-row toggle), so nothing here could be collapsed to pay for it,
    // and the two exclusions above already moved every tool this mount can
    // spare. Taken for Eugene's 2026-09-10 decision ("they are either on or
    // off"); the number itself awaits his sign-off, like the messaging raise.
    //
    // Before that the mount sat exactly on the platform default of 25:
    //
    // This mount carried an UNSIGNED `maxTools: 27` from 2026-08-07, taken when the
    // three self-account feeds (profile views, catch-up cards, Sales Navigator
    // alerts) pushed it from 24 to 27 and resolveMounts, which throws at module
    // scope, would have kept the worker from booting at 25.
    //
    // RESOLVED on 2026-08-09 by REMOVING TOOLS, not by signing the number. The three
    // self-capability probes were one action addressed three ways - same input, same
    // operation, same outputSchema, differing only in which
    // backend path they POSTed to - so they collapsed into a `checks` member on
    // `check_linkedin_account_premium_subscription` (product/KNOWLEDGE.md §4.10), and
    // the `/check-recruiter` and `/check-sales-nav` ROUTES were deleted with them.
    // 27 -> 25, raise gone.
    //
    // 🛑 It beat the two alternatives the earlier note had rejected because it moves
    // nothing between URLs. Splitting the mount, or pushing follow / unfollow to
    // /mcp/linkedin/network, relocates live tools and breaks every mounted client.
    //
    // ⚠️ The first attempt at the merge kept three backend routes and gave the tool a
    // templated `/check-{capability}` path, which `route.pathParams` can fill from an
    // input field at dispatch. Six gates (coverage, contract-parity x2,
    // oracle-freshness, enum-parity, research-parity) key a tool by its LITERAL
    // pathTemplate against the oracle's route list, each with its own copy of
    // `toolKey`, so all six went red. Widening six safety gates to fit one tool was
    // the wrong trade; moving the selection into the BODY of one real route was the
    // right one. Do not re-attempt the templated-path version.
    //
    // The mount is on the default with no headroom bought, so the next tool trips the
    // gate and somebody has to think rather than inherit slack nobody argued for.
    facade: 'none',
  },
  {
    path: '/mcp/linkedin/account-monitor',
    name: 'gtm-linkedin-account-monitor',
    instructions:
      'GTM LinkedIn read-only account health & audit: snapshots, benchmarks, quota hits, block log, activity log, sync runs.',
    selectors: [
      p('linkedin_account_snapshots'),
      p('linkedin_benchmarks'),
      p('linkedin_account_quota_hits'),
      p('linkedin_account_block_log'),
      p('linkedin_account_activity_log'),
      p('linkedin_account_sync_runs'),
    ],
    maxTools: 25,
    facade: 'none',
  },
  {
    path: '/mcp/linkedin/messaging',
    name: 'gtm-linkedin-messaging',
    instructions:
      'GTM LinkedIn conversations & messages: sync the inbox, search history, send messages / voice / InMail / Sales Navigator. Sends are protected (preview → confirm). Answering a person who wrote in the conversation in the last 30 days: name the conversation and pass reply_to_inbound true, and the reply spends no daily limit.',
    selectors: [
      p('linkedin_conversations'),
      p('linkedin_messages'),
      { kind: 'exclude', name: 'get_linkedin_conversations_with_person' },
      { kind: 'exclude', name: 'edit_linkedin_message_on_linkedin' },
      { kind: 'exclude', name: 'start_linkedin_group_member_conversation' },
      // Recruiter writes and live reads run on the recruiter mount. Stored
      // Recruiter rows are also available through conversation and message search here.
      { kind: 'exclude', name: 'sync_my_recruiter_conversations' },
      { kind: 'exclude', name: 'get_my_latest_linkedin_conversations_recruiter' },
      { kind: 'exclude', name: 'get_my_latest_linkedin_messages_recruiter' },
      { kind: 'exclude', name: 'send_linkedin_recruiter_message' },
    ],
    // Keep the page opener on the same mount as the follow-up send.
    maxTools: 29,
    facade: 'none',
  },
  {
    path: '/mcp/linkedin/conversations',
    name: 'gtm-linkedin-conversations',
    instructions: 'Find basic LinkedIn conversations with one person directly in an account mailbox. Use the returned conversation sid on the messaging mount to read messages or reply.',
    selectors: [{ kind: 'tool', name: 'get_linkedin_conversations_with_person' }],
    facade: 'none',
  },
  {
    path: '/mcp/linkedin/message-actions',
    name: 'gtm-linkedin-message-actions',
    instructions: 'Edit the text of a sent basic LinkedIn message by its stored message sid. Preview and confirm the replacement text.',
    selectors: [{ kind: 'tool', name: 'edit_linkedin_message_on_linkedin' }],
    facade: 'none',
  },
  {
    // The Recruiter (talent) inbox, 2026-09-03: the THIRD messenger_type of the
    // conversations / messages tables, whose six tools are declared in their
    // entity packages (accounts x2, conversations x2, messages x2) and mounted
    // HERE by tool selectors rather than on /mcp/linkedin/accounts (exactly on
    // the 25 default, no headroom) or /mcp/linkedin/messaging (27 of its signed
    // 28). A recruiting inbox is one job to an agent (find the thread, read it,
    // answer it), the same argument the messaging mount made, so the six tools
    // ride together. The placement is Eugene's to overrule. See PACKAGES.md.
    path: '/mcp/linkedin/recruiter',
    name: 'gtm-linkedin-recruiter',
    instructions:
      'GTM LinkedIn Recruiter inbox, the third messenger next to LinkedIn and Sales Navigator: read a team account\'s own Recruiter seat and hiring projects, sync its recruiter inbox into the shared conversations / messages tables (messenger_type recruiter, candidates known by talent_id), read the latest threads and one thread\'s messages, and send Recruiter InMails (a new thread, or a reply into one). Needs a Recruiter seat on the account (search accounts with recruiter_status: active) and its stamped seat number; the tools answer 422 recruiter_required / recruiter_seat_unresolvable otherwise (a member on several contracts binds one with get/select recruiter contracts). LinkedIn Recruiter asks for the account\'s password again about every 30 days: the account\'s recruiter_status turns signed_out, the tools answer 409 recruiter_reauth_required whose context.account_url is the account\'s page where the seat holder presses Sign in to Recruiter (the cloud browser opens on Recruiter), and the status is active again once they have; nobody else can sign in for them and the platform never holds the password. Stored history is searchable on the messaging mount with filter.messenger_type = recruiter. Sends are protected (preview then confirm) and spend the contract\'s InMail credits: the account\'s recruiter_inmail_credits, refreshed by check_linkedin_account_premium_subscription (its inmail_credits step); the number is informative only, a send is never held on it: LinkedIn decides, and its refusal answers 422 no_inmail_credits.',
    selectors: [
      { kind: 'tool', name: 'get_linkedin_account_my_recruiter_seat' },
      { kind: 'tool', name: 'get_linkedin_account_my_hiring_projects' },
      // The contract chooser (2026-09-15): list the member's contracts and bind
      // the browser to one, for the seat holder on several contracts.
      { kind: 'tool', name: 'get_linkedin_account_my_recruiter_contracts' },
      { kind: 'tool', name: 'select_linkedin_account_recruiter_contract' },
      { kind: 'tool', name: 'sync_my_recruiter_conversations' },
      { kind: 'tool', name: 'get_my_latest_linkedin_conversations_recruiter' },
      { kind: 'tool', name: 'get_my_latest_linkedin_messages_recruiter' },
      { kind: 'tool', name: 'send_linkedin_recruiter_message' },
      // The status question of a send (2026-10-05): a Recruiter InMail whose
      // answer was lost is asked about here, without the messaging mount. The
      // tool's home is messaging; it is served on both.
      { kind: 'tool', name: 'check_linkedin_message_sent' },
    ],
    maxTools: 25,
    facade: 'none',
  },
  {
    path: '/mcp/linkedin/network',
    name: 'gtm-linkedin-network',
    instructions:
      'GTM LinkedIn network graph: connections, connection requests, invitations, followers, group membership requests, and inviting connections to a LinkedIn event or to follow a company page. Outward actions (send request, withdraw, accept, ignore, remove, invite to event, invite to follow a page, request group membership) are protected (preview → confirm). An invitation with a note: LinkedIn takes a limited number of notes a month, so pass allow_no_note_fallback true when reaching the person matters more than the note.',
    selectors: [
      p('linkedin_connections'),
      p('linkedin_connection_requests'),
      p('linkedin_connection_invitations'),
      p('linkedin_followers'),
      // Declared in linkedin_accounts (its route is /api/linkedin-accounts/{sid}/
      // invite-to-event and that file is the research home), mounted here with
      // the other invitation verbs; 22 -> 23 of the default 25 on 2026-10-08.
      { kind: 'tool', name: 'invite_linkedin_members_to_event' },
      // The page-follow invitation batch (2026-11-04), the same binding;
      // 23 -> 24 of the default 25.
      { kind: 'tool', name: 'invite_linkedin_members_to_follow_company' },
      { kind: 'tool', name: 'request_join_linkedin_group' },
    ],
    maxTools: 25,
    facade: 'none',
  },
  {
    path: '/mcp/linkedin/groups',
    name: 'gtm-linkedin-groups',
    instructions: 'Read group members, find your connections, invite connections, request membership, withdraw a request or leave a group. Use the numeric group_ln_id from scrape_linkedin_search_groups. Start a private conversation with one member using their profile_id as ln_id. Check uncertain sends with check_linkedin_message_sent. Sends and membership changes require preview and confirmation.',
    selectors: [
      { kind: 'tool', name: 'request_join_linkedin_group' },
      { kind: 'tool', name: 'leave_linkedin_group' },
      { kind: 'tool', name: 'get_linkedin_group_members' },
      { kind: 'tool', name: 'get_my_linkedin_group_connections' },
      { kind: 'tool', name: 'invite_linkedin_members_to_group' },
      { kind: 'tool', name: 'start_linkedin_group_member_conversation' },
      { kind: 'tool', name: 'check_linkedin_message_sent' },
      { kind: 'tool', name: 'withdraw_linkedin_group_request' },
    ],
    facade: 'none',
  },
  {
    path: '/mcp/linkedin/content',
    name: 'gtm-linkedin-content',
    instructions:
      'GTM LinkedIn content authoring and engagement: publish a post, comment on a post, react to a post, write, schedule, publish or delete a LinkedIn article (a long-form post, as the member or as a company page, or as an issue of a newsletter the account may publish into), endorse or unendorse a connection\'s skill by id, from one of the team accounts. Posts are addressed by activity URN and need no prior tracking; articles by article_id, the digits every article row answers. The reads here (the scheduled queue, the articles, the newsletters) are private but spend the same posting bucket as publishing; the list of company pages the account may publish as (get_linkedin_administered_companies, where every author_organization_id comes from) spends the account\'s own read budget instead. Every outward write is protected (preview then confirm). Media for a post or an article goes as an https url we download (request_media_upload on the platform mount gives one for a picture or a video: a link the user opens to drop the file, or an upload from a shell; no slot holds a PDF, so a document needs a public https url of its own) or inline as base64; never type out base64 of a pasted image. Reading a post and who engaged with it lives on the scraping and enrichment mounts.',
    selectors: [
      p('linkedin_posting'),
      // The explicit-skill endorse pair from the linkedin_accounts package (see
      // the accounts mount for why it lives here): endorse by skill id, and
      // its undo. Engagement writes next to react / unreact.
      { kind: 'tool', name: 'endorse_linkedin_account_skill_by_id' },
      { kind: 'tool', name: 'unendorse_linkedin_account_skill' },
    ],
    maxTools: 25,
    facade: 'none',
  },
  {
    path: '/mcp/linkedin/scraping',
    name: 'gtm-linkedin-scraping',
    instructions:
      'GTM LinkedIn scraping of people (the regular, Sales Navigator and Recruiter engines), companies, posts, job postings, events, groups, LinkedIn Learning courses, products and schools, plus lookalikes, company employees, decision-makers, post engagers, the three facet-id typeaheads and a search-URL builder that resolves text through them. Every search verb is ONE tool per vertical taking either a structured filter object or a pasted LinkedIn search URL, never both; runs land on your own connected accounts. These are run-now, one-page pulls that return the rows inline. For a saved job over the same sources that repeats on a schedule, dedupes across runs and feeds new leads to a mass action, use /mcp/linkedin/auto-scrapes instead (people and companies only: posts, job postings, events, groups, courses, products and schools are not saveable sources).',
    selectors: [p('linkedin_scraping')],
    // NO maxTools, so the platform default of 25 applies again.
    //
    // This mount carried an UNSIGNED `maxTools: 26` from 2026-08-08, taken when
    // the events pair pushed it from 24 to 26 and resolveMounts (which throws at
    // module scope) would have killed the worker at 25. That raise is RESOLVED,
    // and deliberately not by a second raise: on the same day the eight
    // by-url / by-params tool PAIRS collapsed into eight single tools that take
    // `url` XOR `filters`, which is product/KNOWLEDGE.md §4.10 applied to this
    // surface. 26 became 18, groups landed as the ninth vertical, courses as the
    // tenth, products as the eleventh and schools as the twelfth, and the mount
    // now sat at 22 against the default 25, and at 21 since 2026-08-09, when
    // the separate comment-content method retired into get-post-comments: the two had ALWAYS
    // dispatched the same node verb (`get-comments`, one page, one paid call), so
    // the comment-side fields moved into the commenters projection instead.
    //
    // 🛑 Schools was the LAST node search vertical we did not mirror, so the queue
    // that justified the free slots is empty. The 3 remaining are headroom for a
    // vertical LinkedIn has not shipped yet, not budget to spend: a new search
    // arrives as ONE tool, the same way the last four did.
    //
    // 2026-09-05: the LinkedIn Recruiter people search took two of them, 23/25:
    // the search itself and its facet typeahead, a third id space next to the
    // flagship and Sales Navigator lookups. It lives HERE like every other live
    // list, seat gate or not (the Sales Navigator search is seat-gated too):
    // scraping is the one concept for "run it now, get a list of other
    // entities", and the Recruiter mount stays the inbox (Eugene, 2026-09-05).
    //
    // 2026-10-08: scrape_linkedin_build_search_url took one more, 24/25. It
    // composes the URL of the four people and company searches as ONE tool with
    // one key per search (four separate tools would not fit), and it belongs
    // here because it is these searches' URL and resolves through these
    // typeaheads.
    facade: 'none',
  },
  {
    // The saved-scraping surface, deliberately its OWN mount rather than a
    // tenant of /mcp/linkedin/scraping (which is 21/25 and could not hold 13
    // anyway) or of /mcp/linkedin/account-monitor (which has the room and is
    // declared read-only account health, so 8 write verbs do not belong there).
    // All three packages ride together because they are read as one chain, the
    // same reason mass_actions + mass_action_items share a mount. See
    // PACKAGES.md for the full argument.
    path: '/mcp/linkedin/auto-scrapes',
    name: 'gtm-linkedin-auto-scrapes',
    instructions:
      'GTM LinkedIn auto-scrapes: saved, optionally recurring scraping jobs. One auto-scrape pulls a paginated LinkedIn or Sales Navigator list of people or companies on a schedule, dedupes the rows across runs, and hands every NEW lead to a linked mass action. Use this mount when the ask is standing ("every week, everyone who reacted to our launch post"); for a one-page run-now pull with the rows inline in the response, use /mcp/linkedin/scraping instead. Read it as a chain: search_linkedin_auto_scrapes finds the job, search_linkedin_auto_scrape_runs shows what each execution did, search_linkedin_auto_scrape_results lists the deduped leads (filter by first_seen_run_sid for one run\'s fresh delta). The outreach half lives on /mcp/orchestration/mass-actions: author the mass action there first, then attach it here with set_linkedin_auto_scrape_mass_action. Create, update, delete and run-now are protected (preview then confirm).',
    selectors: [
      p('linkedin_auto_scrapes'),
      p('linkedin_auto_scrape_runs'),
      p('linkedin_auto_scrape_results'),
    ],
    maxTools: 25,
    facade: 'none',
  },
  {
    path: '/mcp/linkedin/enrichment',
    name: 'gtm-linkedin-enrichment',
    instructions:
      'GTM LinkedIn profile / company / post enrichment (lite, standard & full profile, experience, skills, education, posts, featured, and more), run on your own connected accounts.',
    selectors: [p('linkedin_enrichment')],
    maxTools: 25,
    facade: 'none',
  },
  {
    path: '/mcp/linkedin/data',
    name: 'gtm-linkedin-data',
    instructions:
      'GTM LinkedIn stored data plane: the data-request ledger. Every scrape or enrichment call lands here as one row, so this is where you audit what ran and re-read a completed result.',
    selectors: [p('data_requests')],
    maxTools: 25,
    facade: 'none',
  },
  {
    path: '/mcp/linkedin/browsers',
    name: 'gtm-linkedin-browsers',
    instructions:
      'GTM LinkedIn antidetect & cloud browser infrastructure: browsers (create / run / stop / delete / access keys), proxies (connectivity & location checks), logs, cloud-browser occupancy & sessions, and the delete of a LinkedIn account whose browser is already gone (delete_linkedin_account; an account with a live browser goes with delete_antidetect_browser). Create/run/stop/delete are protected (preview → confirm). These verbs are SINGLE-browser. To act on MANY browsers under ONE approval - provision N, or run/stop/delete a set - do not loop the single verbs: author a mass action on /mcp/orchestration/mass-actions (scope generate for "create N", scope objects for run/stop/delete over existing browsers) and monitor the ma_ sid.',
    selectors: [
      p('antidetect_browsers'),
      p('antidetect_browser_proxies'),
      p('antidetect_browser_logs'),
      p('cloud_browsers'),
      p('cloud_browser_sessions'),
      // Declared in linkedin_accounts (its route is /api/linkedin-accounts/{sid}),
      // excluded from the accounts mount, served here (2026-12-10).
      { kind: 'tool', name: 'delete_linkedin_account' },
    ],
    maxTools: 25,
    facade: 'none',
  },
  {
    path: '/mcp/linkedin/platform',
    name: 'gtm-linkedin-platform',
    instructions:
      'GTM LinkedIn - platform integration: the admin-gated custom-request escape hatch (execute_linkedin_custom_request, one arbitrary own-account HTTP call for endpoints the typed methods do not cover; feature-flagged + host-allowlisted). Protected (preview then confirm). Webhooks moved to /mcp/orchestration/webhooks.',
    selectors: [p('linkedin_custom_requests')],
    maxTools: 25,
    facade: 'none',
  },
  {
    // gtm.service.orchestration owns the platform-wide webhook registry: one
    // subscription set and one delivery log for every producer service, not
    // just LinkedIn. Mass actions are the same service's other half and have
    // their own mount below (see PACKAGES.md).
    path: '/mcp/orchestration/webhooks',
    name: 'gtm-orchestration-webhooks',
    instructions:
      'GTM webhooks - the platform-wide event subscriptions and their delivery log. Register / update / delete / test a webhook, replay its failed deliveries over a window, and audit deliveries with search_webhook_logs (counts by status, event type, response code). A single delivery\'s retry or cancel and the period metrics are REST only since 2026-11-06 (no tool here): an agent re-arms with replay_webhook and stops with update_webhook status off. One registry covers every producer service, so filter delivery rows by source_service and account_sid, not by channel. Mutations, replays and test-sends are protected (preview then confirm).' + ACCOUNT_LIMIT_NOTE + ' To receive one account\'s events, narrow the webhook with filters.account_sid from a key that is not limited.',
    selectors: [por('webhooks'), por('webhook_logs')],
    maxTools: 25,
    facade: 'none',
  },
  {
    // The mass-action execution plane: the parent run and its per-target items.
    // Both packages belong on ONE mount because the two are read together - you
    // find the run, then drill into the items that failed inside it.
    path: '/mcp/orchestration/mass-actions',
    name: 'gtm-orchestration-mass-actions',
    instructions:
      'GTM mass actions - bulk execution across every channel. A run holds a plan of up to 3 steps and one item per target. This is the ONE approval path for doing anything to many rows at once: LinkedIn connects and reactions, bulk email, AND the antidetect-browser / account fleet verbs (antidetect-browsers.create [generate scope: "provision N browsers"] / run / stop / delete / generate-cloud-browser-access-key / revoke-cloud-browser-access-key, linkedin-accounts.update-sync-config, linkedin-accounts.set-smart-limits [the account-wide smart-limit switch; run it BEFORE a limit-row run over the same senders], linkedin-account-smart-limits.update / reset-hold). Label edits and full resync are single-account only (their own tools set_linkedin_account_label / reset_linkedin_account_sync), not mass steps. Scope is objects (existing rows), targets (payload identities), generate (mint N new rows; step 1 must be a .create verb), or none (a standing run). To START one, always preview_mass_action first: it validates the whole plan, prices it, flags destructive steps, and returns a commit_token that create_mass_action consumes; that one approval covers every item and every step, so pass the token through unchanged. Connection requests with a note: set args.allow_no_note_fallback true, or every item whose note cannot go fails. To WATCH one, get_mass_actions_metrics answers "where is it" in a single call (in_flight 0 means it is caught up) and the run status is only active or paused, never an outcome. To STEER one, pause / resume / release_mass_action_canary; delete_mass_action is the stop path. The items are where per-target truth lives, so drill into them with search_mass_action_items (current_step, the object cursor incl. what a generate step minted, and step_log[] per step: what ran, what it minted and cost, what it said when it broke). Fix failures with retry_mass_action_items, which resumes each item at its own current_step and never re-runs a completed step. Retry and delete are protected (preview then confirm).' + ACCOUNT_LIMIT_NOTE + ' Such a caller runs the single verbs, one account at a time.',
    selectors: [por('mass_actions'), por('mass_action_items')],
    maxTools: 25,
    facade: 'none',
  },
  {
    path: '/mcp/id/identity',
    name: 'gtm-id-identity',
    instructions:
      'GTM identity: the current user (read), teams (search, get, create, update) and team members & invitations (invite with a preset, operator or view_only, or an explicit token list; re-scope, remove, resend). Removing a member is protected (preview → confirm). Deleting a workspace, transferring its ownership, editing the current user, accepting an invitation and the active sessions are the app\'s own doors: REST only since 2026-11-06, no tool here.',
    // sessions is declared here and serves nothing since 2026-11-06: both of
    // its tools are REST only (surface api), the selector stays so the package
    // keeps its home.
    selectors: [pid('users'), pid('teams'), pid('team_members'), pid('sessions')],
    maxTools: 25,
    facade: 'none',
  },
  {
    // The delegated-access surface: who or what may act on this team's behalf,
    // and how the team takes it back. An API key is a machine acting as the
    // team, an OAuth authorization is a third-party app acting for the user, and
    // an account share is another TEAM acting through this team's connected
    // account. All three are granted and revocable, which is why account_shares
    // mounts here rather than on identity (the org roster) or on its own URL.
    path: '/mcp/id/access',
    name: 'gtm-id-access',
    instructions:
      'GTM identity: API keys (search, get, revoke), the caller\'s OAuth authorizations (search, revoke), and connected-account shares. Minting, rotating or re-scoping a key, widening a grant and the OAuth client registry are REST only since 2026-11-06 (a secret never passes through a model; a client registers itself at /oauth/register), so no tool here does them. Revokes and recalls are protected (preview → confirm). A share lends ONE connected account to another team, revocably: create_account_share issues it, search_account_shares lists what this team lent out, list_received_account_shares lists what it borrowed, and the share ends with recall_account_share (by the owner) or return_account_share (by the holder). Permanent account transfers are deliberately not exposed here.',
    // oauth_clients is declared here and serves nothing since 2026-11-06: all
    // five of its tools are REST only (surface api), the selector stays so the
    // package keeps its home.
    selectors: [pid('api_keys'), pid('oauth_clients'), pid('oauth_authorizations'), pid('account_shares')],
    maxTools: 25,
    facade: 'none',
  },
  {
    path: '/mcp/id/billing',
    name: 'gtm-id-billing',
    instructions:
      'GTM billing: subscriptions (search, get, apply / unapply, change the plan, add-ons), transactions & invoices, payment methods (list, add-card link for the workspace\'s subscription or a named one), and the workspace\'s email servers, each a paid unit of its subscription (search, buy, rename, change the plan, delete, move mailboxes in, retry a failed run). Money-moving actions are protected (preview → confirm): the first call of change_billing_subscription, of create_email_box and of resize_email_box is the preview, its preview_result carries the money. Checkout, pause, resume, cancel and undo-cancel, the product catalog, removing a card, the transactions metrics and the email server checkout confirm are the app\'s own doors: REST only, no tool here.',
    selectors: [
      // billing_products serves nothing since 2026-11-06: its one tool is REST
      // only (surface api), the selector stays so the package keeps its home.
      pid('billing_products'),
      pid('billing_subscriptions'),
      pid('billing_transactions'),
      pid('billing_payment_methods'),
      // email_boxes (2026-11-12): a server is one unit of the workspace's
      // subscription, bought, resized and given back through it, so it sits with
      // the other money verbs. 7 served of 10: confirm-checkout, preview-create and
      // preview-resize are REST only (surface api).
      pid('email_boxes'),
    ],
    maxTools: 25,
    facade: 'none',
  },
  {
    path: '/mcp/id/platform',
    name: 'gtm-id-platform',
    instructions:
      'GTM platform: notifications (search, get, metrics), SSL certificates (create, update, issue, poll with get, renew, delete), support escalation (escalate_to_human hands the current issue to the human support team; the team replies to the user\'s account email), the team\'s own API request log (search_api_requests / get_api_request_metrics: every call made with an api key or an OAuth client, your own included; how many, how many failed, which tools, which clients), and upload slots (request_media_upload: a one-time link the user opens to drop a file, or an upload from a shell, and the public file_url to pass on, e.g. to create_linkedin_post, instead of base64). Certificate mutations are protected (preview → confirm).',
    selectors: [pid('notifications'), pid('ssl_certificates'), pid('support_requests'), pid('api_requests'), pid('media_uploads')],
    maxTools: 25,
    facade: 'none',
  },
  {
    // gtm.service.email (2026-11-13), four mounts by what an agent is doing:
    // running mailboxes, setting a server up, working the inbox, and list
    // hygiene. The three definitions of email_accounts that are REST only
    // (create, bulk-create-imap, bulk-action) and create of email_oauth_apps
    // serve nothing here: a secret or a bulk payload never passes through a
    // model. This mount is at the default 25 since the connect links joined it
    // (2026-11-27): they ride with the verb that makes them.
    path: '/mcp/email/accounts',
    name: 'gtm-email-accounts',
    instructions:
      'GTM email mailboxes: find one with search_email_accounts, then read it, change its limits, warmup and tracking, pause or resume its sending, start a sync, and follow its sync runs, activity log and health. To connect a mailbox, request_email_account_connect_link returns a page its owner signs in on, so no password passes through here; bulk_create_email_accounts connects many through a service account or an app-only application; a mailbox that needs new credentials takes reconnect_email_account. A connect link lives 7 days unless ttl_hours says otherwise, and is a record: search_email_connect_links and get_email_connect_link read it, extend_email_connect_link gives the same URL more time, renew_email_connect_link replaces the URL, revoke_email_connect_link cancels it. Connecting with a password or a refresh token in the request, and the batch verbs over many mailboxes, are REST only. Disconnect, delete, and the renew and revoke of a connect link are protected (preview → confirm).'
      + EMAIL_SERVER_NOTE,
    selectors: [
      pem('email_accounts'),
      pem('email_connect_links'),
      pem('email_account_sync_runs'),
      pem('email_account_activity_log'),
      pem('email_account_health'),
      emailBoxes,
      emailAccountDirectory,
    ],
    maxTools: 25,
    facade: 'none',
  },
  {
    path: '/mcp/email/infrastructure',
    name: 'gtm-email-infrastructure',
    instructions:
      "GTM email setup, per server: the server's settings and what a new mailbox starts with (get_email_box_settings, update_email_box_settings, apply_email_box_settings_defaults), the sign-in applications mailboxes connect through (Google and Microsoft: search, update, verify, delete; registering one carries its secret and is REST only), the domains mailboxes send from with their public DNS state (search_email_domains, check_email_domain_dns), and tracking and sending domains (add, verify DNS, delete). Deletes and applying the defaults to every mailbox are protected (preview → confirm)."
      + EMAIL_SERVER_NOTE,
    selectors: [
      pem('email_box_settings'),
      pem('email_oauth_apps'),
      pem('email_domains'),
      pem('email_tracking_domains'),
      pem('email_sending_domains'),
      emailBoxes,
    ],
    maxTools: 25,
    facade: 'none',
  },
  {
    path: '/mcp/email/messaging',
    name: 'gtm-email-messaging',
    instructions:
      'GTM email inbox and sending: search_email_threads for triage, get_email_thread_llm_context to read a conversation, send_email_message to write (new mail, a reply by reply_to_email_message_sid, a forward; now or scheduled). Give every send a client_reference: a repeat under the same key is never sent twice, and after a timeout check_email_message_sent says what the send came to. Single messages: search, get with the body, update (read, flag, folders), archive, delete, attachments and the raw source. Sending and deleting are protected (preview → confirm).'
      + EMAIL_SERVER_NOTE,
    selectors: [
      pem('email_messages'),
      pem('email_threads'),
      pem('email_folders'),
      emailBoxes,
      emailAccountDirectory,
    ],
    maxTools: 25,
    facade: 'none',
  },
  {
    path: '/mcp/email/deliverability',
    name: 'gtm-email-deliverability',
    instructions:
      'GTM email deliverability: the stop-list (addresses no mailbox of the workspace writes to: search, add, lift, metrics), the bounce and complaint log, and opens, clicks and unsubscribes (search and metrics each). Check an address against the stop-list before a campaign with search_email_suppressions. Lifting an address is protected (preview → confirm).'
      + EMAIL_SERVER_NOTE,
    selectors: [
      pem('email_suppressions'),
      pem('email_bounce_log'),
      pem('email_engagements'),
      emailBoxes,
      emailAccountDirectory,
    ],
    maxTools: 25,
    facade: 'none',
  },
  {
    // gtm.service.calendars, the accounts side: connecting a calendar, its
    // calendars, the links a person signs in through and the account's log. The
    // CalDAV create is REST only (it takes a password). The two scheduling reads of
    // the calendar_accounts package (free-busy, availability) ride on
    // /mcp/calendars/events with the events they read; the tools' own `mount`
    // field says the same thing.
    path: '/mcp/calendars/accounts',
    name: 'gtm-calendars-accounts',
    instructions:
      'GTM calendar accounts: a person\'s calendar at Google, Microsoft or a CalDAV server (iCloud, Fastmail, Nextcloud), connected to the workspace. To connect one, request_calendar_account_connect_link and send the person its connect_url; a mailbox that is already connected gives its calendar through connect_calendar_account_from_email_account. Then search_calendar_accounts (status active means it is read and takes writes), search_calendars for its calendars, and search_calendar_account_activity_log when an account stopped syncing. Events, free time and bookings are on /mcp/calendars/events.',
    selectors: [
      pcal('calendar_accounts'),
      { kind: 'exclude', name: 'get_calendar_free_busy' },
      { kind: 'exclude', name: 'find_calendar_availability' },
      pcal('calendars'),
      pcal('calendar_connect_links'),
      pcal('calendar_account_activity_log'),
    ],
    maxTools: 25,
    facade: 'none',
  },
  {
    // gtm.service.calendars, the scheduling side: the events, the free time and
    // the booking. search_calendar_accounts and search_calendars ride here too:
    // an event is written into a calendar, and a free-time question names accounts.
    path: '/mcp/calendars/events',
    name: 'gtm-calendars-events',
    instructions:
      'GTM calendar events and scheduling over the connected calendars (Google, Microsoft, CalDAV). To book: search_calendar_accounts for the people, find_calendar_availability for a time everybody is free, search_calendars for a calendar the account can write into (is_read_only false), then create_calendar_event with the attendees and a call. search_calendar_events lists what is in the calendars (a repeating meeting as its dates); update_calendar_event and delete_calendar_event take scope for one date of a series or the whole of it; respond_to_calendar_event answers an invitation. Every write goes to the person\'s own calendar at its provider, and the attendees are told by the provider.',
    selectors: [
      pcal('calendar_events'),
      { kind: 'tool', name: 'get_calendar_free_busy' },
      { kind: 'tool', name: 'find_calendar_availability' },
      { kind: 'tool', name: 'search_calendar_accounts' },
      { kind: 'tool', name: 'search_calendars' },
    ],
    maxTools: 25,
    facade: 'none',
  },
  {
    path: '/mcp/support/knowledge',
    name: 'gtm-support-knowledge',
    instructions:
      'GTM support knowledge base: help articles, guides and the API reference, searched over the published docs site. search_knowledge first (English query, help-article wording; read ALL returned chunks), get_kb_article for a full page. Knowledge only, so pair with platform tools for the user\'s own account state.',
    selectors: [{ kind: 'package', id: 'mcp.support/kb_articles' }],
    maxTools: 25,
    facade: 'none',
  },
  {
    // Unified facade: everything behind 3 meta-tools, for clients that want one
    // URL. list_toolsets → get_toolset_tools → call_tool (same gates/limits).
    path: '/mcp',
    name: 'gtm-mcp',
    instructions:
      'GTM unified MCP endpoint: the whole platform behind 3 meta-tools. Call list_toolsets to see the domains, get_toolset_tools to inspect one (verbose:true shows what each tool takes), then call_tool to run any tool by name. Dangerous tools still require the preview → confirm step.',
    // All SIX services, support included. The facade does not route through
    // these selectors: discovery comes from the catalog of domain mounts that
    // index.ts passes in (every non-facade mount, support.knowledge among them)
    // and call_tool resolves against the whole registry, so the KB tools were
    // already callable here while this list said otherwise. What the list does
    // drive is the declared surface: the /health tool count for this path and
    // the number quoted in PACKAGES.md. Listing three services made both
    // under-report by 2. `support` is a ServiceId like any other; that the KB
    // runs in-worker against the Mintlify docs index instead of on a backend
    // service is a dispatch detail (localHandler), not a reason to leave it
    // out of the one endpoint that is supposed to be the whole platform.
    selectors: [
      { kind: 'service', service: 'linkedin' },
      { kind: 'service', service: 'id' },
      { kind: 'service', service: 'orchestration' },
      { kind: 'service', service: 'email' },
      { kind: 'service', service: 'calendars' },
      { kind: 'service', service: 'support' },
    ],
    facade: 'toolsets',
  },
];
