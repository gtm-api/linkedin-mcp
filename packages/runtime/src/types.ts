import type { z } from 'zod';

export type ServiceId = 'linkedin' | 'id' | 'orchestration' | 'email' | 'calendars' | 'support';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type ToolOperation =
  | 'search' | 'get' | 'create' | 'update' | 'delete'
  | 'metrics' | 'group_by' | 'action';

export type EnvelopeKind =
  | 'search' | 'get' | 'create' | 'update'
  | 'delete_simple' | 'delete_cascade'
  | 'metrics' | 'group_by'
  | 'action' | 'action_async';

export type ToolAvailability = 'ga' | 'stub_501';

export interface RouteMeta {
  service: ServiceId;
  method: HttpMethod;
  /** Path relative to the service base URL, incl. the /api prefix and {sid}
   *  literal, e.g. '/api/linkedin-accounts/{sid}/check-premium'. */
  pathTemplate: string;
  /** Input field bound to {sid} in the template. Default 'sid'. */
  sidParam?: string;
  /** Extra {var} → input-key bindings for non-sid path params. */
  pathParams?: Record<string, string>;
  /** GET/DELETE: which input keys become query params. Default: all non-path,
   *  non-_meta keys. */
  queryParams?: string[];
  /**
   * Input keys that travel as request HEADERS: header name -> input key
   * (2026-11-13). For an argument the backend reads off the request and not
   * off its body or query: gtm.service.email runs one deployment per email
   * server of a workspace, and the server a call is for is named by the
   * `Email-Box-SID` header, which the gateway routes on before any controller
   * runs. The key is taken out of the body and the query; an absent, null or
   * empty value sends no header. A header this runtime sets itself
   * (Authorization, Team-SID, X-Trace-Id, Accept, Content-Type) cannot be
   * bound: buildRegistry refuses it.
   */
  headerParams?: Record<string, string>;
}

export interface ToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  /** Always false - we only ever call our own backend. */
  openWorldHint: boolean;
}

/** See ToolDefinition.sentCheck. */
export interface SentCheck {
  /** A served tool that takes the send's account field and client_reference. */
  tool: string;
  /** Arguments fixed per send verb, e.g. check_linkedin_posting_sent's verb. */
  args?: Record<string, string>;
  /**
   * The input that names the account the send ran on, on the send and on the
   * check alike. Default 'linkedin_account_sid'; the email send asks by
   * 'email_account_sid' (2026-11-13).
   */
  accountKey?: string;
  /**
   * The tool that lists the account's attempts, named to a send that carried no
   * key. Default 'search_linkedin_account_activity_log'.
   */
  activityLogTool?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  toolClass?: 'trivial' | 'typical' | 'complex' | 'meta-protocol';
  service: ServiceId;
  entity: string;
  mount: string;
  route: RouteMeta;
  operation: ToolOperation;
  envelope: EnvelopeKind;
  availability: ToolAvailability;
  /** Server-side preview→commit gate applies (destructive / paid). */
  dangerous: boolean;
  /**
   * A dangerous tool whose preview call asks the backend what the confirm
   * would do (ported from gs.mcp 2026-11-07: change_billing_subscription's money
   * rides its first call, where preview_billing_subscription_change was a tool of
   * its own). The preview gate calls this route with the tool's own args on the
   * first call alone, under the caller's token and team, and carries the
   * envelope's result as preview_result; a route that does not answer degrades
   * to the plain preview (fail-open: the confirm call re-checks everything).
   */
  previewRoute?: RouteMeta;
  /**
   * A send keyed by the caller's client_reference: the tool that answers what
   * the send came to without sending (sent, in_flight, unknown, not_sent), and
   * the arguments it takes fixed for this verb. A send this worker's fuse cut
   * is in doubt, not failed, so the timeout answer hands the caller that call,
   * filled with the send's own account, client_reference and whatever the send
   * said in a header, the email server among them (error-map.ts timeoutAdvice,
   * 2026-11-11; the account field and the headers 2026-11-13).
   * tests/sent-check-parity.test.ts
   * holds every keyed send to naming a served check tool.
   */
  sentCheck?: SentCheck;
  /** Evidence a write succeeded for these arguments, and how to verify it if the receipt is lost. */
  writeReceipt?: {
    matches: (envelope: unknown, args: Record<string, unknown>, traceId: string) => boolean;
    advice: string;
  };
  /**
   * Where the route is public (2026-11-06; the shared contract with gs.mcp,
   * MCP_SURFACE_V2.md section 7 of the getsales umbrella, rule 1). `both` (the
   * default, omitted): a tool on its mount and a line in the public REST
   * reference. `api`: a line in the reference and NO tool: the definition
   * stays in the registry for the generator, the coverage gate and the
   * research gate, and no mount serves it, the facade's call_tool refuses it.
   * For what cannot pass through a model (a secret, a bulk payload, a person's
   * own gesture in the app) and, here, for the 32 shared id and webhook-logs
   * verbs gs.mcp cut on 2026-11-06, REST only on both registries until gtm's
   * own call numbers say which may go.
   */
  surface?: 'both' | 'api';
  /**
   * Input fields the REST route takes and the TOOL does not offer (2026-11-13):
   * what cannot pass through a model, a password or a key. The public REST
   * reference documents them, since it is projected from `inputSchema`; an MCP
   * client is never shown the slot (input-schema.ts registeredShape leaves them
   * out), and the strict parse refuses one sent anyway. For a route that is
   * worth a tool without its secret: gtm.service.email's reconnect answers a
   * link the mailbox's owner signs in on, and also takes IMAP passwords inline.
   * Top-level keys only, each optional in `inputSchema`: a route that needs a
   * secret on every call is `surface: 'api'` as a whole.
   */
  restOnlyInputs?: string[];
  /**
   * A request of this route that can be sent as it stands, shown as the example of the public
   * reference (2026-12-24). Without one a docs renderer invents it from the schema, every field at
   * once and true for every boolean, which for a route that takes one of several identifiers is a
   * request the backend refuses. tests/request-examples.test.ts parses each with the tool's schema.
   */
  requestExample?: Record<string, unknown>;
  /** ACTION verbs only: this verb's OWN surface takes a filter/targets[] set, which
   *  the owning service drains. Mirrors #[ApiMethod(..., massAction:)] (§R4). */
  massAction?: boolean;
  /** ACTION verbs only: orchestration may run this verb as a mass-action plan step,
   *  calling it once per item over the service's /internal hop. Mirrors
   *  #[ApiMethod(..., stepEligible:)] (§R4). Independent of massAction in both
   *  directions: a fan-out verb can have no executor arm, and a single-target verb
   *  can be a plan step because orchestration mints the items. */
  stepEligible?: boolean;
  /** Bulk verbs that MUST be paced (anti-spam send-class). Only meaningful on top of
   *  massAction or stepEligible: a verb that is neither cannot mandate pacing. */
  scheduleRequired?: boolean;
  /**
   * The smart-limit bucket a call of this tool spends on the account that runs it
   * (send_messages, scraping, self_account_sync, ...). Set on every tool whose
   * route dispatches to the account's LinkedIn browser, writes and live reads
   * alike, because that is what the platform paces: calls of one bucket are
   * spaced per account, a short wait is slept server-side, a longer one answers
   * 429 rate_limited with context.retry_after. Drives the `Paced` marker and the
   * pacing note of the toolset listing (tool-description.ts, facade.ts).
   */
  pacedBucket?: string;
  /** Response fields carrying one-time secrets (exempt from redaction). */
  allowSecretFields?: string[];
  /** MUST include `_meta` (usage analytics). */
  inputSchema: z.AnyZodObject;
  /** Typed envelope schema; used by contract tests, not for SDK validation. */
  outputSchema: z.ZodTypeAny;
  annotations: ToolAnnotations;
  docsPath?: string;
  /**
   * In-worker execution instead of a backend HTTP call (e.g. the support
   * knowledge tools). Returns a SUCCESS envelope object; throwing maps
   * to an internal_error result. `route` stays as inert metadata for tooling.
   */
  localHandler?: (ctx: DispatchContext) => Promise<unknown>;
}

export interface ToolPackage {
  /** e.g. 'mcp.linkedin/linkedin_accounts'. */
  id: string;
  service: ServiceId;
  entity: string;
  tools: ToolDefinition[];
}

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  // Structural compatibility with the SDK's CallToolResult (open shape).
  [key: string]: unknown;
}

export interface AuthScope {
  /** Raw Bearer JWT - forwarded verbatim upstream; NEVER logged. */
  token: string;
  /** Team-SID header override, or null (backend falls back to the token claim). */
  teamSid: string | null;
  /**
   * The `access_identity.team_sid` CLAIM off the bearer, when the token carries
   * one. Deliberately separate from `teamSid`: that field is the Team-SID
   * HEADER and backend-client forwards it verbatim, so putting a claim in it
   * would start sending a header we do not send today. This one is never
   * forwarded. It exists so a cost control can key on the billing tenant in the
   * normal case, which is a client that sends no Team-SID header at all.
   */
  tokenTeamSid?: string | null;
  /**
   * Read off the token's `access_identity.actor_type` claim, so the union is
   * Core\Enums\ActorType and nothing else: `support` is a real case the backend
   * mints, and `mcp_agent` never was one (AccessIdentityValue::validate()
   * rejects it).
   */
  actor: { type: 'user' | 'support' | 'api_key' | 'system' | 'agent'; sid: string | null };
  permissions: string[];
  /** uuid - propagated to the backend as X-Trace-Id. */
  traceId: string;
  mountPath: string;
}

export interface Logger {
  info(event: Record<string, unknown>): void;
  error(event: Record<string, unknown>): void;
}

export interface PreviewGateConfig {
  /** True when a secret is configured. Dangerous tools refuse to run if false. */
  enabled: boolean;
  secret: string | null;
  ttlSeconds: number;
}

export interface RateLimitConfig {
  /** Off means every tool call passes. Never a silent default: env.ts sets it. */
  enabled: boolean;
  /**
   * 10 or 60. Those are the only two periods Cloudflare's rate-limit binding
   * accepts, and the isolate-local fallback uses the same value so the two
   * enforcement paths cannot disagree about what a window is.
   */
  windowSeconds: number;
  /** Ceiling on ALL tool calls per subject per window. 0 disables the bucket. */
  callsPerWindow: number;
  /**
   * Ceiling on the subset whose annotations say `readOnlyHint: false`, per
   * subject per window. Always <= callsPerWindow: a write also spends a call.
   */
  writesPerWindow: number;
}

export interface RuntimeConfig {
  envName: string;
  version: string;
  baseUrls: Record<ServiceId, string>;
  backendTimeoutMs: number;
  responseCharBudget: number;
  /** Max JSON-RPC messages accepted in one batched POST. */
  maxBatchSize: number;
  rateLimit: RateLimitConfig;
  previewGate: PreviewGateConfig;
}

// Single-use commit-token store (KV-backed in the worker; in-memory in tests).
export interface CommitTokenStore {
  get(jti: string): Promise<string | null>;
  put(jti: string, value: string, ttlSeconds: number): Promise<void>;
}

/**
 * One Cloudflare rate-limit binding ([[ratelimits]] in wrangler.toml).
 * Structurally identical to the platform's `RateLimit` type, restated here so
 * the runtime package needs no @cloudflare/workers-types dependency. The
 * binding counts and decides in one call and reports nothing but success, so
 * the limit and the period live in wrangler.toml, not in RateLimitConfig.
 */
export interface EdgeRateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface RuntimeDeps {
  config: RuntimeConfig;
  logger: Logger;
  commitTokens?: CommitTokenStore;
  /**
   * Platform rate-limit bindings, one per bucket. Absent (local dev, tests, an
   * env that binds neither) means the gate falls back to an isolate-local
   * counter, which is weaker and says so in the error it returns.
   */
  rateLimiters?: { calls?: EdgeRateLimiter; writes?: EdgeRateLimiter };
  now?: () => number;
  /**
   * Worker-provided capability bindings for local tools (e.g. Vectorize/AI for
   * the support KB), keyed by consumer. Kept untyped here so the runtime stays
   * platform-agnostic; the owning package narrows its own entry.
   */
  extensions?: Record<string, unknown>;
}

export interface DispatchContext {
  tool: ToolDefinition;
  args: Record<string, unknown>;
  scope: AuthScope;
  deps: RuntimeDeps;
  /**
   * Team the caller asked this ONE call to run in (facade `call_tool`
   * `team_sid`, top-level or lifted out of `arguments` on tools that do not
   * own the field). Consumed by the team-scope middleware, which exchanges the
   * bearer for a sibling-team installation token; never part of `args`, so it
   * can never leak into a backend body.
   */
  teamSidOverride?: string | null;
}
