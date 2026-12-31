# Package & mount map

The registry holds one `mcp.{service}/{entity}` package per entity; a **mount** groups several of
them behind one URL and is the thing that carries a tool budget. The default budget is **25 tools**;
a mount may declare its own `maxTools`, and two do today (`/mcp/linkedin/accounts`, 29, and
`/mcp/linkedin/messaging`, 29).
Tool authoring reads this file to place a new tool, `apps/worker/src/mounts.config.ts` declares
the mounts, and the coverage gate tracks progress toward full coverage.

Rule: every public `/api` endpoint → exactly one tool (1:1). The counts below are read off the
**built registry** (`buildRegistry` + `resolveMounts` over the packages the worker mounts), not off
a plan. Every row marked ✅ is shipped. All four backend services are at full MCP coverage:
`gtm.service.email` got its package on 2026-11-13, and the worker serves its four mounts since the release of
2026-11-15 (version 511dd373).

Since 2026-11-06 a tool definition carries a `surface`: `both` (the default, a tool on its mount and
a line in the public REST reference) or `api` (the line in the reference and NO tool: the definition
stays in the registry for the generator and the gates, no selector picks it, the facade's `call_tool`
refuses it). 30 shared id and webhook-logs verbs are `api` here, the shared contract of
MCP_SURFACE_V2.md section 7 of the getsales umbrella: 28 of the 32 gs.mcp cut on 2026-11-06 (a delete
of a shared tool waits on gtm's own call numbers; the other four, the certificate verbs, came back
on 2026-11-07, gtm has no brand to fold them into), and two more on 2026-11-07, whose routes the app
still calls. Two of gtm's own joined them on 2026-11-12, the email-boxes `preview-resize` and
`confirm-checkout` routes, 32 in all, and four of gtm.service.email's on 2026-11-13 (the mcp.email
section says which and why), 36 in all. So a row below reads **defined (served)** where the two differ,
and a mount's count is what it serves.

## mcp.linkedin: 15 mounts / 211 tools

> 2026-07-24 service split: `linkedin-tracked-posts` / `-comments` / `-engagements` / `-searches` /
> `-search-results` left this backend for `gs.service.signals`, and the outbound authoring verbs
> collapsed into the stateless `linkedin-posting` group (`create-post`, `comment`, `react`). Post
> READING is `linkedin-scraping` (get-post-comments / -commenters / -reactors / -resharers) and
> `linkedin-enrichment` (post-details); the saved-search job store is gone, so `/mcp/linkedin/data`
> is the execution journal alone.

| Mount group | Mount | Registry packages (tools) | Tools | Status |
|---|---|---|---|---|
| accounts | `/mcp/linkedin/accounts` | linkedin_accounts (26 of 41; skill endorsements are on content, Recruiter reads and selectors on recruiter, event and page invitations on network, group membership on groups, and the delete of an account whose browser is gone on browsers), linkedin_account_smart_limits (3) | 29 | ✅ (budget **29**, at cap) |
| account_monitor | `/mcp/linkedin/account-monitor` | linkedin_account_snapshots (1), linkedin_benchmarks (1), linkedin_account_quota_hits (1), linkedin_account_block_log (1), linkedin_account_activity_log (2), linkedin_account_sync_runs (3) | 9 | ✅ |
| messaging | `/mcp/linkedin/messaging` | linkedin_conversations (14 of 17), linkedin_messages (15 of 19). Recipient lookup, Recruiter operations, editing and the group member opener have their own mounts. | 29 | ✅ (budget **29**, at cap) |
| conversations | `/mcp/linkedin/conversations` | `get_linkedin_conversations_with_person` from linkedin_conversations | 1 | ✅ |
| message_actions | `/mcp/linkedin/message-actions` | `edit_linkedin_message_on_linkedin` from linkedin_messages | 1 | ✅ |
| recruiter | `/mcp/linkedin/recruiter` | the LinkedIn Recruiter messenger (the third `messenger_type`, 2026-09-03), mounted by tool selector: 4 from linkedin_accounts (get-my-recruiter-seat, get-my-hiring-projects, get-my-recruiter-contracts, select-recruiter-contract) + 2 from linkedin_conversations (sync-my-recruiter-conversations, get-my-latest-recruiter) + 3 from linkedin_messages (get-my-latest-recruiter, send-recruiter, and check-sent, which is served on messaging too). Stored recruiter rows stay searchable on messaging (filter.messenger_type = recruiter) | 9 | ✅ |
| network | `/mcp/linkedin/network` | linkedin_connections (6), linkedin_connection_requests (7), linkedin_connection_invitations (6), linkedin_followers (3), plus the event invitation, page-follow invitation and group membership request from linkedin_accounts | 25 | ✅ |
| groups | `/mcp/linkedin/groups` | `request_join_linkedin_group` (also on network), `withdraw_linkedin_group_request`, `leave_linkedin_group`, `get_linkedin_group_members`, `get_my_linkedin_group_connections` and `invite_linkedin_members_to_group` from linkedin_accounts, plus `start_linkedin_group_member_conversation` and `check_linkedin_message_sent` from linkedin_messages | 8 | ✅ |
| content | `/mcp/linkedin/content` | linkedin_posting (18: create-post, repost, comment, react, delete-post, delete-comment, unreact, get-scheduled-posts, delete-scheduled-post, check-sent, create-article, update-article, publish-article, get-articles, get-article, delete-article, get-newsletters, get-administered-companies) + 2 from linkedin_accounts (endorse-skill-by-id, unendorse-skill: the accounts mount is at cap, and they are engagement writes) | 20 | ✅ |
| scraping | `/mcp/linkedin/scraping` | linkedin_scraping (25; the Recruiter people search + its facet typeahead joined 2026-09-05, one home per live list, seat gate or not; the search-URL builder 2026-10-08, one tool for the four people and company searches) | 25 | ✅ (budget 25, at cap) |
| auto_scrapes | `/mcp/linkedin/auto-scrapes` | linkedin_auto_scrapes (10), linkedin_auto_scrape_runs (2), linkedin_auto_scrape_results (1) | 13 | ✅ |
| enrichment | `/mcp/linkedin/enrichment` | linkedin_enrichment (22) | 22 | ✅ |
| data | `/mcp/linkedin/data` | data_requests (2) | 2 | ✅ |
| browsers | `/mcp/linkedin/browsers` | antidetect_browsers (13), antidetect_browser_proxies (3), antidetect_browser_logs (1), cloud_browsers (1), cloud_browser_sessions (2), plus `delete_linkedin_account` from linkedin_accounts (2026-12-10: the account half of `delete_antidetect_browser`, for an account whose browser is already gone; the accounts mount is at cap) | 21 | ✅ |
| platform | `/mcp/linkedin/platform` | linkedin_custom_requests (1, admin-gated escape hatch) | 1 | ✅ |

`/mcp/linkedin/auto-scrapes` shipped 2026-07-27 and is a **new mount, not a tenant of an existing
one** - the 13 routes it covers were the last of this service's ratchet debt, so `linkedin.baseline`
went 13 → 0 and `linkedin.uncovered_routes` is empty. The three
auto-scrape packages (13 tools) ride together for the same reason `mass_actions` +
`mass_action_items` do: they are read as one chain (find the saved job → drill into the run that
executed it → read the leads that run discovered), and the child search tools are useless without the
parent. Neither existing candidate was honest:

- **`/mcp/linkedin/scraping`** (23 / 25) is the nearest domain and still the wrong home. It does not
  fit at all (21 + 13 = 34, so it would take a budget of 34 and gut the reason the cap exists), and
  the two surfaces answer different questions - the design research (§9.6, in the private
  monorepo) layers them deliberately: scraping is
  a run-now, one-page pull with the rows inline in the HTTP response, one `scraping` bucket slot per call;
  an auto-scrape is a saved, deduped, multi-page, optionally recurring job with persisted results and
  a new-lead delta. The mount instruction on each now names the other, so the router is explicit.
- **`/mcp/linkedin/account-monitor`** (9 / 25) fits on arithmetic alone and is wrong on every other
  axis. That mount is declared read-only account health and audit; auto-scrapes carry 8 write verbs
  (create, update, delete, pause, resume, run-now, set-/unset-mass-action). The LinkedIn account is
  only the *executor* that paginates the source, not the subject, so an LLM asked to "pull everyone
  who liked our launch post every week" would never open a mount described as account health.

It sits at **13 / 25**, which leaves room for the surface to grow (the research defers a
pool-executor mode and a v2 signals consumer) without another budget conversation.

`/mcp/linkedin/messaging` has 29 slots. The company-page opener joined the existing
conversation and message tools on 2026-12-04 so a caller can open a page conversation
and continue it on the same mount.

2026-09-16 - `media_uploads` was built in this package set next to `linkedin_posting` and moved to
`mcp.id` the same day (see the id section): uploading a file is a platform primitive, not a LinkedIn
one. content is back at 10 of 25, linkedin at 177; create-post keeps its `url` arm.

2026-10-05 - linkedin 187 to 189: `check_linkedin_connection_request_sent` (network 21 to 22) and
`check_linkedin_posting_sent` (content), the check-sent of round 5 of one key, one send. Two rows were
behind the registry and are read off it now: content counted 8 posting tools and 10 on the mount
(`repost_linkedin_post` joined the package on 2026-09-22 and was never counted, so it is 10 and 12 with
check-sent), and accounts counted 23 of 29 and 26 on the mount (the 2026-09-22 raise to 29: the
position and services tools), which is 26 of 32 and 29.

2026-11-21 - linkedin 192 to 199, content 12 to 19: the article family joined `linkedin_posting`
(`create_linkedin_article`, `update_linkedin_article`, `publish_linkedin_article`,
`get_linkedin_articles`, `get_linkedin_article`, `delete_linkedin_article`,
`get_linkedin_newsletters`): LinkedIn's long-form posts and newsletter issues, as a draft, a
scheduled share or a publication, as the member or as a company page, on the same route group
(`/api/linkedin-posting/*`), mount and `posting` bucket as the posts, with no `maxTools` change
(19 of 25). The two sends (a create with a share, publish) take the one key and ask
`check_linkedin_posting_sent` by the verbs `create-article` and `publish-article`; the four writes
are protected, the three reads are the queue's kind (a browser dispatch, nothing mutated). The
heading was two behind the registry before this change (192 served against 190 written), so it
reads 199 now.

2026-11-22 - linkedin 199 to 200, content 19 to 20: `get_linkedin_administered_companies` joined
`linkedin_posting` on the owner's word of 2026-11-22 (without it a caller cannot learn the values of
`author_organization_id`): one page of the company pages (COMPANY and SHOWCASE) the account may
publish as, each with its `company_id`, the digits every `author_organization_id` on the mount takes,
and through `get_linkedin_newsletters` the way to a page's `newsletter_id`. A read of the queue's kind
(a browser dispatch, nothing mutated) on the same route group and mount, but on the `self_account_sync`
bucket, not `posting`: a discovery read before a page post must not spend a posting unit. 20 of 25, no
`maxTools` change.

`resolveMounts` throws at module scope on the 29th tool, which kills the worker isolate rather than
degrading one mount, and `tests/worker-boot.test.ts` is the only thing that catches it: read its
headroom table before authoring a messaging tool.

2026-09-01 - the linkedin counts here went 159 to 168, which is this file catching up rather than
the surface changing. The table was last regenerated on 2026-08-12 and three packages grew under it:
`linkedin_posting` 3 to 8 (the undo half of every write verb on 2026-08-20, then the scheduled-queue
pair on 2026-08-21: `delete_linkedin_post`, `delete_linkedin_comment`, `unreact_linkedin_post`,
`get_linkedin_scheduled_posts`, `delete_linkedin_scheduled_post` - the group is still stateless, the
queue lives on LinkedIn and nothing is stored on this service), `antidetect_browsers` 10 to 13
(`list_antidetect_browser_proxy_countries` and `check_antidetect_browser_proxy` on 2026-08-20,
`get_antidetect_browser_seat_usage` on 2026-08-28) and `linkedin_messages` 12 to 13
(`delete_linkedin_message_on_linkedin`, the recall verb, on 2026-08-20). Every budget absorbed it
without a raise: `content` sits at 8 / 25 and `browsers` at 20 / 25, and messaging spent one of its
three free slots.

## mcp.orchestration: 2 mounts / 23 tools defined, 20 served

`gtm.service.orchestration` owns the cross-service plumbing: one webhook registry and one delivery
log for every producer service, plus mass actions. Base URL `ORCHESTRATION_BASE_URL` (local `:8025`,
`:8056` through the mitm tap).

| Mount group | Mount | Registry packages (tools) | Tools | Status |
|---|---|---|---|---|
| webhooks | `/mcp/orchestration/webhooks` | webhooks (7), webhook_logs (4 defined, 1 served: metrics, retry and cancel are REST only since 2026-11-06) | 8 | ✅ |
| mass_actions | `/mcp/orchestration/mass-actions` | mass_actions (10), mass_action_items (2) | 12 | ✅ |

2026-10-05 - the header went 22 to 23 and the webhooks row 10 to 11, which is this file catching up
with the registry rather than the surface changing: `replay_webhook` (the paced re-arm of failed and
platform-cancelled deliveries) joined the `webhooks` package on 2026-09-09 and was never counted here.

2026-11-06 - the webhooks row 11 to 8: `get_webhook_logs_metrics`, `retry_webhook_log` and
`cancel_webhook_log` are REST only (`surface: api`, the shared contract with gs.mcp): the window and
the statuses of `replay_webhook` cover a re-arm, `update_webhook` status off is the agent's stop, and
the delivery health is a dashboard's. The three definitions stay in the package and in the public
OpenAPI; no mount serves them.

⚠️ `webhooks` + `webhook_logs` moved here from `mcp.linkedin/platform` at the 2026-07-26
orchestration cutover: the registry is platform-wide, so the log carries `account_sid`
(prefix-agnostic) and `source_service` instead of the old `linkedin_account_sid`, and `include`
accepts `webhook` only (the log cannot join another service's account table). The 6 + 4 route paths
did not change.

`mass_action_items` shipped 2026-07-27 and opened the `/mcp/orchestration/mass-actions` mount with
its 2 tools (`search_mass_action_items`, `retry_mass_action_items`). `retry` is the service's only
`mass_action: true` route, so its allow-list waiver in
`fixtures/contract-oracle/mass-action-allowlist.json` is gone and that list is empty for
orchestration. The 10 parent `mass_actions` tools landed on the same mount later that day
(`preview_` / `create_` / `search_` / `get_` / `delete_mass_action`, `get_mass_actions_metrics`,
`pause_` / `resume_mass_action`, `release_mass_action_canary`, `append_mass_action_items`), which
took the orchestration ratchet
to **0** and emptied its `drift-ledger.json` lists: the service is at full MCP coverage. All four
parent lifecycle verbs are `massAction: false` / `stepEligible: false` by declaration, not by
omission: the fan-out this service performs is the RUN, and its control surface is single-target
(the backend's SERVICE_CONVENTIONS §R4: the flags describe the verb's own request shape, not what
the run does).

⚠️ **`create_mass_action` is deliberately `dangerous: false`.** Two different `commit_token`s exist
and they collide on the JSON key. The BACKEND one is minted by `POST /api/mass-actions/preview` and
consumed by `POST /api/mass-actions`: a 15-minute HMAC over the plan + scope + schedule + canary +
caller, and the run's single consent artifact. The WORKER one is the preview-gate token that
`server-factory.ts` injects into every `dangerous: true` tool. Had create carried the gate, the gate
would have read the caller's backend token, failed to verify it as its own HMAC, and answered
"request a fresh preview" without ever calling the backend, so no run could ever be committed. The
backend contract is also the stronger gate (it validates and prices the whole plan before a single
item is enrolled), and the research locks exactly one consent layer for plan mode. `buildRequest`
(`runtime/src/url.ts`) was narrowed in the same change to strip `commit_token` only for
`dangerous` tools, since on a non-dangerous tool no gate ever touched the args and the field is the
tool's own. `delete_mass_action` keeps the generic gate: its input is a bare sid.

Things the tools do NOT expose, because the live controllers do not serve them (research describes
all of them): on the child surface, `include[]` (`MassActionItemSearchRequest` declares no include
rule and the controller never builds an `included` block) and a `counts` block (`mcpSearch` is called
without one); on the parent surface, the same missing `counts` block, and the `items` /
`failed_items` / `cancelled_items` includes (only `metrics` is built, and only by `get`). Run-level
aggregation is the parent's `metrics` tool.

## mcp.id: 4 mounts / 86 tools defined, 56 served

| Mount group | Mount | Registry packages (tools) | Tools | Status |
|---|---|---|---|---|
| identity | `/mcp/id/identity` | users (2 defined, 1 served), teams (6 defined, 4 served), team_members (6 defined, 5 served), sessions (2 defined, 0 served) | 10 | ✅ |
| access | `/mcp/id/access` | api_keys (7 defined, 3 served), oauth_clients (5 defined, 0 served), oauth_authorizations (3 defined, 2 served), account_shares (5) | 10 | ✅ |
| billing | `/mcp/id/billing` | billing_products (1 defined, 0 served), billing_subscriptions (14 defined, 7 served), billing_transactions (4 defined, 3 served), billing_payment_methods (3 defined, 2 served), email_boxes (10 defined, 7 served) | 19 | ✅ |
| platform | `/mcp/id/platform` | notifications (4 defined, 3 served), ssl_certificates (7), support_requests (3), api_requests (2), media_uploads (1) | 16 | ✅ |

2026-11-16 - id 85 defined to 86, served unchanged: `preview_email_box_create` (`surface: api`), the
quote of a server purchase, and the `previewRoute` of `create_email_box`. Until then the first call of
`create_email_box` carried no price, because no backend route priced a purchase, and an agent could not
tell the user what buying a server costs; `resize_email_box` already quoted through `preview-resize`.
The quote says how the purchase would be paid (`charged_now`, `checkout` or `kept_seat`), what it charges
now, the server's recurring price and whether the plan's machine can be had (`available`,
`unavailable_reason`). The resize quote carries the same two availability fields: since the same day
gtm.service.id refuses a purchase or a plan change before any charge when the plan's machine type is out
of stock (503 `email_server_out_of_stock`, `email_server_stock_unknown`) or, for a change down in place,
when the server's disk grew past the smaller plan's (409 `email_box_disk_does_not_shrink`).

2026-11-14 - id 84 defined and 55 served to 85 and 56: `mcp.id/email_account_directory`, one tool,
`search_email_account_directory` over id's mailbox directory (ADR 001 D13: every mailbox of the workspace
across its email servers, each with the server that holds it). It is served on no id mount: it rides
beside `search_email_boxes` on the three email mounts whose tools name a mailbox (mcp.email below), so
a client that mounted one of them finds a mailbox and the `email_box_sid` to address it with in one
read. Defined on 2026-11-13 as `surface: api` while the owner's question on naming only the mailbox
was open; served once that question was closed by the rules (2026-11-14).

2026-11-12 - id 48 served to 55, billing 12 to 19: `mcp.id/email_boxes`, the workspace's email servers
(ADR 001 D12, several per workspace), authored once the backend and the Email Accounts screen had
settled the contract. A server is one unit of the subscription, so it sits with the other money verbs.
`create_email_box`, `resize_email_box` and `delete_email_box` are behind the preview gate, and the first
call of `resize_email_box` carries the quote of `preview-resize` (`previewRoute`), which is
`surface: api` like `confirm-checkout`, the app's own step after the Paddle checkout it opens. The id
ratchet went 9 to 0.

2026-11-07 - id 46 served to 48, two rulings on the shared verbs. platform 12 to 16: `search_`, `get_`,
`delete_` and `issue_ssl_certificate` are served again. GetSales cut its certificate reads because they
ride `get_whitelabel`; gtm has no brand entity, so that fold is GetSales's alone and create, update,
issue, poll and renew work as one door here. billing 14 to 12: `preview_billing_subscription_change`
(now the first call of `change_billing_subscription`, `previewRoute` on the tool, one door for the money)
and `get_billing_subscription_update_payment_method_link` (`get_billing_payment_method_add_link` takes
`subscription_sid`) are `surface: api`; the app calls both routes, so they stay.

2026-11-06 - id 75 served to 46: 29 tools are REST only (`surface: api`), the shared contract with
gs.mcp (MCP_SURFACE_V2.md section 7 of the getsales umbrella, where the same verbs left the registry
the same day). identity 16 to 10: `update_current_user`, `delete_team`, `transfer_team_ownership`,
`accept_team_member_invitation`, `search_sessions`, `revoke_session` (the app's own doors: a cascade
with no return, an owner's gesture, the invite code in the invitee's browser, the Active sessions
panel). access 20 to 10: `create_api_key`, `update_api_key`, `rotate_api_key`, `get_api_keys_metrics`
(a secret never passes through a model), the five oauth_clients tools (a client registers itself at
`/oauth/register`; what is connected is `search_oauth_authorizations`), `update_oauth_authorization`
(an agent must not widen its own grant). billing 22 to 14: `search_billing_products`,
`create_billing_subscription_checkout`, `pause_` / `resume_` / `cancel_` / `undo_cancel_billing_subscription`,
`get_billing_transactions_metrics`, `delete_billing_payment_method` (an owner's decisions behind the
Billing page; a checkout_url outside the app is dead). platform 17 to 12: `delete_notification` and
the four certificate verbs that came back the next day (above). A package whose every tool is REST only
(sessions, oauth_clients, billing_products) keeps its selector on its mount and serves nothing. The
definitions stay in the packages and in the public OpenAPI, where their Contract line says no tool
serves them; a delete waits on gtm's own call numbers (the one per-route sample in the umbrella,
Amplitude `api.called` over 2026-09-01 to 09-10, counts one `create_api_key`, one `rotate_api_key`,
four `search_billing_products` and nothing on the other 29).

2026-08-16 - the `credits` mount and the `credit_transactions` package were removed with the
platform-wide credits exit; data-bus reads are no longer metered.

2026-09-01 - the id counts were stale in both directions and are now read off the registry: billing
21 to 22 (`undo_cancel_billing_subscription` landed 2026-08-20), and the section header and the
totals came DOWN, because the 2026-08-26 observability retirement edited the platform row (16 to 14,
one package gone) without touching either. 16 + 20 + 22 + 14 = 72 tools over 15 packages.

2026-09-14 - `api_requests` (2 tools, `search_api_requests` / `get_api_request_metrics`) joins the
platform mount: the team's own log of external API traffic, written by every answering service into
its `api_request_log` and merged by gtm.service.id behind one public surface (research
`api_requests.md`). It is what the SPA dashboard reads, and an agent's way to see its own footprint
("how many calls did I make today, did any fail"). Platform 14 to 16, id 72 to 74, 15 to 16 packages.

2026-09-16 - `media_uploads` (1 tool, `request_media_upload`) joins the platform mount: the
platform's upload slots (research `media_uploads.md` in gtm.service.id). A slot of a purpose
(`post_media` today) answers a one-time link a person opens to drop the file (or a shell fills with
`curl -T`), a pre-signed S3 form when a type is given, and the public `file_url` a consumer
downloads, e.g. `create_linkedin_post` `images[].url`. Built on the linkedin content mount first and
moved here the same day. Platform 16 to 17, id 74 to 75, 16 to 17 packages.

⚠️ `account_shares` moved here from `mcp.linkedin/platform` at the 2026-07-26 handover cutover: a
handover binds TWO tenants that may live in different clusters, so the record and its tools belong on
`gtm.service.id`, and the LinkedIn service now exposes only the six internal `/internal/handover/*`
channel verbs (never MCP tools). `account_transfers` stays out of MCP **by design**: its 4 controller
methods carry no `#[ApiMethod]`, which is the gate, so an LLM can never give a connected account away
permanently.

**`account_shares` (5 tools) shipped 2026-07-27 onto `/mcp/id/access`, and got NO mount of its own.** This
supersedes the earlier plan for a `/mcp/id/handover` mount. `access` is already the "who may act on
this team's behalf, and how do I take it back" surface: an API key is a machine acting as the team,
an OAuth authorization is a third-party app acting for the user, and a share is another *team* acting
through this team's connected account. All three are granted and revocable, which is why `recall` and
`return` read naturally next to `rotate` and `revoke`. The alternatives were worse for
discoverability: `/mcp/id/identity` is the org roster (users, teams, members, sessions) and a share
crosses tenants rather than adding one to yours; `/mcp/id/platform` is the leftovers drawer
(notifications, certificates, support) and nothing about delegation belongs there; and
a standalone 5-tool mount would mean a client that mounted `/mcp/id/access` to manage delegated
access silently could not see the one grant that hands over a live LinkedIn identity. It fits without
a budget change: 15 + 5 = **20 / 25**.

The 5 routes were this service's whole ratchet debt, so shipping them took `ratchet.json`
`id.baseline` 5 → 0, emptied `id.uncovered_routes` in `drift-ledger.json`, and cleared both entries
from `fixtures/contract-oracle/mass-action-allowlist.json` (`recall` and `return` declare
`massAction: true`, which is what closes the waiver; declaring `false` would have failed the parity
gate the other way).

## mcp.email: 4 mounts / 70 tools defined, 66 served

| Mount group | Mount | Registry packages (tools) | Tools | Status |
|---|---|---|---|---|
| accounts | `/mcp/email/accounts` | email_accounts (18 defined, 15 served), email_connect_links (5), email_account_sync_runs (1), email_account_activity_log (1), email_account_health (1), and `search_email_boxes` and `search_email_account_directory` of mcp.id by tool selector | 25 | ✅ (budget 25, at cap) |
| infrastructure | `/mcp/email/infrastructure` | email_box_settings (4), email_oauth_apps (5 defined, 4 served), email_domains (2), email_tracking_domains (4), email_sending_domains (4), and `search_email_boxes` | 19 | ✅ |
| messaging | `/mcp/email/messaging` | email_messages (12), email_threads (4), email_folders (1), `search_email_boxes` and `search_email_account_directory` | 19 | ✅ |
| deliverability | `/mcp/email/deliverability` | email_suppressions (4), email_bounce_log (2), email_engagements (2), `search_email_boxes` and `search_email_account_directory` | 10 | ✅ |

2026-11-13 - `@gtm/mcp-email`, authored by the `research-to-mcp` skill from
`product/research/gtm.service.email/entities/`: one definition per public route, 65 in 15 packages.
The ratchet fell from 65 to 0 and the ledger is empty.

2026-11-27 - email 65 to 70 defined and 61 to 66 served, accounts 20 to 25 (at cap):
`mcp.email/email_connect_links`, the hosted connect link as a record with a lifecycle
(gtm.service.email `93cf629`, research `email_connect_links.md`). `search_email_connect_links`,
`get_email_connect_link`, `extend_email_connect_link` (the same URL lives longer),
`renew_email_connect_link` (a new URL; the old one and every sign-in started through it stop) and
`revoke_email_connect_link`, the last two behind the preview gate since each stops a URL somebody
holds. They ride with the verb that makes a link, `request_email_account_connect_link`, which takes
`ttl_hours` (1 to 720, default 168; until then a link lived a fixed 24 hours) and answers
`email_connect_link_sid`; the reconnect link of `reconnect_email_account` lives 7 days too. The
accounts mount has no slot left: the next tool there needs a decision on the mount, not a raise.
The five routes arrived with their tools, so the ratchet stayed 0.

**The server a call is for.** A workspace may own several email servers (email boxes, `em_bx_*`, the
registry is `mcp.id/email_boxes`), each its own deployment of gtm.service.email with its own database,
behind one public prefix. The gateway routes a request by its `Email-Box-SID` header, and a request
that names none lands on the workspace's primary server. So every email tool takes an optional
`email_box_sid` (`packages/mcp.email/shared.ts`), and the runtime takes it out of the body and the
query and sends it as that header: `route.headerParams`, new with this package
(`packages/runtime/src/url.ts`; a header the runtime sets itself cannot be bound). `search_email_boxes`
rides on all four mounts by tool selector, so a client that mounted one email URL can read the sids
it may name. The public reference documents the header once per document (`components.parameters`).

**REST only (surface api), 4.** `create_email_account` (three of its four forms carry a refresh token
or IMAP and SMTP passwords; the grant form is `bulk_create_email_accounts` with one address, and a
person's own sign-in is `request_email_account_connect_link`), `bulk_create_email_accounts_imap` (up
to 100 rows, each with its passwords), `create_email_oauth_app` (the application's secret) and
`bulk_action_email_accounts` (six verbs behind one name, two of which take mailboxes away, over up to
500 sids; a model runs the single verbs, each behind its own gate). The rule is MCP_SURFACE_V2.md
section 2 of the getsales umbrella: a secret or a bulk payload never passes through a model.

**A tool without its secret.** `reconnect_email_account` and `update_email_oauth_app` are tools whose
REST routes also take credentials (`connection`, `imap_password`, `smtp_password`; `client_secret`).
Those fields are `restOnlyInputs`, new with this package: on the schema, so the REST reference
documents them, and never shown to an MCP client (`input-schema.ts` leaves them out and the strict
parse refuses one sent anyway).

**Behind the preview gate, 12.** `send_email_message`; `delete_email_account`,
`disconnect_email_account`, `delete_email_message`, `delete_email_suppression`,
`delete_email_tracking_domain`, `delete_email_sending_domain`, `delete_email_oauth_app`;
`renew_email_connect_link` and `revoke_email_connect_link` (2026-11-27: each stops a link's URL);
`apply_email_box_settings_defaults` (it overwrites the limits of every mailbox of a server); and
`bulk_action_email_accounts`, which is REST only and carries the flag for the reference.

**A send in doubt.** `send_email_message` names its check (`sentCheck`, generalized on 2026-11-13 to
the account field of the service: `email_account_sid` here). A send this worker's fuse cut is answered
with the `check_email_message_sent` call, filled with the mailbox, the key and the server the send
named, never with "retry". `tests/sent-check-parity.test.ts` holds it.

**Where a tool is narrower than its research block**, the block says so under "As built" and the gate
that would otherwise fail carries the reason: the four metrics tools that take `period` alone
(`request-parity-baseline.json`, `missing_keys`), the two message filters the search request's rule
list omits (`unknown_keys`), the daily-sends filter and the machine read
(`FILTER_NOT_THE_ENTITY_FILTER` and `ITEM_NOT_A_DOMAIN` in `tests/contract-parity.test.ts`), and one
enum with no PHP rule behind it (`enum-parity-baseline.json`).

Three choices were built as working answers on 2026-11-13 and closed by the rules on 2026-11-14, each
as built. The optional `email_box_sid` on every tool is the box parameter ADR 001 D12 named for the
agent surface; a tool that names the mailbox alone can come later as a change of the default, with the
field still optional. `bulk-action` is REST only: one door per action (its six verbs are tools
already), and a bulk payload does not pass through a model. `daily-sends` is a tool with an output
schema of its own: its research row signs the route as `mcp`. The rule behind each is in the Decisions
of `product/research/gtm.service.email/entities/email_box_settings.md` and `email_accounts.md`.

## mcp.calendars: 2 mounts / 28 tools defined, 27 served

| Mount group | Mount | Registry packages (tools) | Tools | Status |
|---|---|---|---|---|
| accounts | `/mcp/calendars/accounts` | calendar_accounts (12 defined: 9 served here, 2 on events, 1 REST only), calendars (5), calendar_connect_links (3), calendar_account_activity_log (1) | 18 | built 2026-12-31, not shipped |
| events | `/mcp/calendars/events` | calendar_events (7), `get_calendar_free_busy` and `find_calendar_availability` from calendar_accounts, and `search_calendar_accounts` and `search_calendars` | 11 | built 2026-12-31, not shipped |

2026-12-31 - `@gtm/mcp-calendars`, authored with the service from
`product/research/gtm.service.calendars/entities/`: one definition per public route, 28 in 5
packages, so the service enters the registry with a ratchet of 0 and an empty ledger. One
definition is REST only (`surface: 'api'`): the CalDAV create of calendar-accounts takes the
account's password on every call, and the hosted page of a connect link has the same form. The two
scheduling reads of calendar-accounts (free-busy, availability) ride on the events mount with the
events they read; the accounts and calendars searches ride there too, since a booking names an
account and a calendar. Every output schema was parsed against the answers of a running service
on a private stand, a live CalDAV server behind it, before the package was committed.

The worker needs `CALENDARS_BASE_URL` (wrangler.toml), and the preflight refuses a deploy while
nothing healthy answers `https://app.gtm-api.com/calendars/v4/live`: this package ships after the
service is live (the umbrella's product/deployment/DEPLOY_QUEUE.md, `2026-12-31-calendars-service`).

## mcp.support: 1 mount / 2 tools

No backend service: the two tools are `localHandler`s that query the Mintlify discovery index over
the published docs site (`kb_articles/mintlify-retriever.ts`), so the 1:1 `/api` rule does not apply
here. No bundled index and no fallback - when the docs index is unreachable the tool errors rather
than answering from stale local data (Eugene, 2026-08-14).

| Mount group | Mount | Registry packages (tools) | Tools | Status |
|---|---|---|---|---|
| knowledge | `/mcp/support/knowledge` | kb_articles (2: search_knowledge, get_kb_article) | 2 | ✅ |

## Facade

`/mcp` exposes three facade tools over six services. Its catalog serves 383 tools
(LinkedIn 212, ID 56, orchestration 20, email 66, calendars 27 and support 2). The other 39
definitions are available through REST.

The support row used to be left out of the facade's selectors, with the note that "support is not a
service". That was wrong twice over. `support` is a `ServiceId` like the other three, and the
selectors never gated reachability in the first place: `list_toolsets` and `get_toolset_tools` are
projections of the catalog `index.ts` hands the facade (`DOMAIN_MOUNTS`, i.e. **every** non-facade
mount, `support.knowledge` among them), and `call_tool` resolves names against the whole
`registry.byName`. Both KB tools were already callable through `/mcp` while this file said they were
outside it. The selector list drives one thing only: the DECLARED surface, which is the `/health`
tool count for this path and the number quoted here. Listing three services made both under-report by
2, so the fourth selector was added on 2026-07-27 and `tests/worker-boot.test.ts` now asserts the
facade's declared set equals the registry, which is what stops that number drifting again. The KB
running on a local handler over the docs index instead of a backend service is a dispatch detail
(`localHandler`), not a reason to hide it from the one endpoint that is meant to be the whole platform.

Totals: **72 registry packages / 422 tools defined, 383 served**, over **28 mounts + 1 facade**. By
service: linkedin 212 (27 packages), id 87 defined and 56 served (19), orchestration 23 defined and 20
served (4), email 70 defined and 66 served (16), calendars 28 defined and 27 served (5), support 2 (1).
Every number in this file is read off
the built registry (`buildRegistry` over the six barrels, then `resolveMounts` over `MOUNTS`); the per-mount ones are the headroom table
`tests/worker-boot.test.ts` prints on a green run, so re-run it rather than editing a count by hand.

2026-11-06 - linkedin 189 to 192 and scraping 24 to 25 (at cap) is this file catching up with the
registry on the day the surface flag landed, not the surface changing: the tools arrived with the
October and November linkedin work and were never counted here. /health counts the served registry
(`tools: 262` today) since the same day.

No coverage debt remains. `gtm.service.linkedin`, `gtm.service.id`, `gtm.service.orchestration` and
`gtm.service.email` are each at full coverage (ratchet 0, empty ledger): linkedin and id got there on
2026-07-27 with the auto-scrapes and account-shares packages, email on 2026-11-13 with its whole
package at once (65 routes, the service's entire public surface until that day).

Live smoke coverage is no longer a thing to remember. `/mcp/linkedin/auto-scrapes` shipped without a
row and the gap sat here as a written-down follow-up; `/mcp/support/knowledge` had the same gap and
nobody had noticed it at all. Both now have rows, and the table they live in
(`tests/e2e/smoke-mounts.ts`) throws at COLLECTION time when a mount in `mounts.config.ts` has none,
so `pnpm test` goes red on the offline run rather than a mount shipping unexercised. The same module
checks each row against the registry: the named tool has to be on that mount, a row's "stub" has to
actually be `availability: 'stub_501'`, and its arguments have to satisfy the tool's own schema.
That last pair caught two rows calling live GA tools (`scrape_linkedin_similar_profiles`,
`enrich_linkedin_person_contact_info`) in the belief they were stubs.
