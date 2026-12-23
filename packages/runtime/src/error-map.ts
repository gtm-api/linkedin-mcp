import type { DispatchContext, ToolDefinition, ToolResult } from './types';

// The backend error envelope (McpException::render). `meta` is present only on
// delete_blocked; most errors omit it.
interface ErrorEnvelope {
  success: false;
  error: {
    code: string;
    message: string;
    recoverable?: boolean;
    suggestion?: string;
    field_errors?: Record<string, Array<{ rule?: string; message?: string } | string>>;
    blockers?: Array<Record<string, unknown>>;
    context?: Record<string, unknown>;
  };
  meta?: { trace_id?: string };
}

function traceFooter(env: ErrorEnvelope): string[] {
  const out: string[] = [];
  if (env.meta?.trace_id) out.push(`trace: ${env.meta.trace_id}`);
  return out;
}

// Map a backend error envelope to an MCP tool result. Never throws; always
// isError:true with actionable, code-specific guidance for the model.
export function mapErrorEnvelope(
  status: number,
  env: ErrorEnvelope,
  ctx: DispatchContext,
): ToolResult {
  const e = env.error ?? { code: 'internal_error', message: 'Unknown error' };
  const code = e.code ?? 'internal_error';
  const tool = ctx.tool.name;
  const lines: string[] = [];
  if (['not_found', 'validation_failed', 'service_unavailable', 'rate_limited'].includes(code) && typeof e.context?.exceptionClass === 'string') {
    lines.push(`exceptionClass: ${e.context.exceptionClass}`);
  }

  switch (code) {
    case 'validation_failed': {
      lines.push(`Validation failed for ${tool}:`);
      for (const [field, errs] of Object.entries(e.field_errors ?? {})) {
        for (const fe of errs) {
          // `rule` is the machine code, `message` the copy. A throw site that wrote no
          // copy leaves the two IDENTICAL (McpException fills message from the reason),
          // and echoing `x [x]` at the model is noise, not a second signal.
          const rule = typeof fe === 'string' ? undefined : fe.rule;
          const message = typeof fe === 'string' ? fe : (fe.message ?? '');
          const text = rule && rule !== message ? `${message} [${rule}]` : (message || rule || '');
          lines.push(`  • ${field}: ${text}`);
        }
      }
      if (e.suggestion) lines.push(e.suggestion);
      break;
    }
    case 'nothing_to_update':
    case 'relation_not_found':
      lines.push(e.message);
      if (e.suggestion) lines.push(e.suggestion);
      break;
    case 'not_found':
      lines.push(e.message);
      lines.push(e.suggestion ?? 'Verify the sid, or use the matching search tool to look it up.');
      break;
    case 'invalid_transition':
    case 'duplicate_rejected':
    case 'conflict':
      lines.push(e.message);
      if (e.context) lines.push(`context: ${JSON.stringify(e.context)}`);
      if (e.suggestion) lines.push(e.suggestion);
      break;
    case 'delete_blocked': {
      lines.push(e.message);
      for (const b of e.blockers ?? []) {
        lines.push(`  • [${b.severity}] ${b.description} -> ${b.resolution_hint ?? b.resolution ?? ''}`);
      }
      break;
    }
    case 'rate_limited':
    case 'limit_exceeded': {
      lines.push(e.message);
      // `retry_after` is seconds when a middleware set it and an ISO 8601
      // timestamp when the backend named the clock it keeps (bucket_saturated,
      // sync_in_progress, recruiter_inmail_cooldown); both are rendered as
      // what they are, so the model never reads a date as a number of seconds.
      const retry = e.context?.retry_after;
      if (typeof retry === 'number') lines.push(`Retryable: retry after ${retry}s.`);
      else if (typeof retry === 'string' && retry !== '') lines.push(`Retryable: retry after ${retry}.`);
      // A cap is no clock: waiting does not lift it, the message says what to change.
      else if (code === 'rate_limited') lines.push('Retryable after a short backoff.');
      if (e.suggestion) lines.push(e.suggestion);
      break;
    }
    // 402. Every one of these is a slot/plan decision (seat cap, webhook cap),
    // never a transient failure, and the backend ships a machine-readable code
    // plus a `context` that usually names the repair, so the context is surfaced
    // rather than dropped.
    case 'payment_required':
      lines.push(e.message);
      if (e.context) lines.push(`context: ${JSON.stringify(e.context)}`);
      lines.push('This is a plan/quota decision, not a transient failure. Inspect the workspace plan with search_billing_subscriptions or get_billing_subscription (the catalog is the billing-products route of the REST API, no tool); buying more capacity is add_billing_subscription_addon / change_billing_subscription.');
      break;
    case 'unauthorized':
      lines.push(e.message);
      lines.push('The backend rejected the token (likely expired). Ask the user to reconnect the GTM connector.');
      break;
    // 403. Three shapes hide behind one code, and the difference decides what the
    // model should do next, so they are split rather than dumped as a JSON blob.
    // The backend gate (CheckPermissions) puts a machine-readable `reason` in
    // context; the permission ones also carry the exact token.
    case 'forbidden': {
      const reason = typeof e.context?.reason === 'string' ? e.context.reason : undefined;
      const required =
        typeof e.context?.required_permission === 'string' ? e.context.required_permission : undefined;

      if (reason === 'scope_missing' && required) {
        // The single most likely 403 after permission enforcement went on. Retrying
        // is pointless: the token set is frozen on this connection. Both repair
        // paths are named because which one applies depends on how the caller
        // connected, and the model cannot tell from here.
        lines.push(`${tool} requires the '${required}' permission and this connection does not carry it.`);
        lines.push(
          `Two ways to fix it, both needing a human: ask a workspace admin to add '${required}' to the member's permissions, or reconnect the GTM connector and consent to a scope that includes it.`,
        );
        lines.push('Do not retry with the same credentials, and do not try a different tool to get the same data: the answer will not change until the permission is granted.');
      } else if (reason === 'not_a_user_actor') {
        // The caller is authenticated as something that is not a person (an API
        // key, the system identity), so there is no profile to return and no
        // permission that would create one. Saying so stops the model hunting for
        // a missing scope or a substitute tool. Client report via Peter,
        // 2026-08-26: the old answer was a 422 about a `sid` field the caller
        // never sent, on a route that takes no sid.
        lines.push(e.message);
        if (e.suggestion) lines.push(e.suggestion);
        lines.push('Do not retry and do not switch tools: nothing granted to this credential will produce a user. Reconnect through OAuth, or use a signed-in session, if the profile is genuinely needed.');
      } else if (reason === 'route_not_declared') {
        lines.push(`${tool} was refused by the server's permission gate because the route it calls declares no required permission.`);
        lines.push('This is a server-side configuration gap, not a missing permission on your side. Nothing the caller can grant will unblock it. Report it with the trace id below.');
      } else {
        lines.push(e.message);
        if (e.context) lines.push(`context: ${JSON.stringify(e.context)}`);
        lines.push('Do not retry: a 403 is a decision about the caller, not a transient failure.');
      }
      break;
    }
    case 'not_implemented':
      lines.push(`${tool} is planned but not shipped yet. The contract is locked, the capability lands in a future release.`);
      lines.push('Do not retry; pick an alternative tool or ask the user how to proceed.');
      break;
    case 'service_unavailable':
      lines.push(e.message);
      if (e.suggestion) lines.push(e.suggestion);
      else if (e.recoverable !== false) lines.push('Temporary: retry in a few seconds.');
      break;
    case 'internal_error':
    default:
      lines.push(e.message || 'Internal error.');
      lines.push('Unexpected server error. Share the trace id below with support.');
      break;
  }

  lines.push('', ...traceFooter(env));
  return {
    content: [{ type: 'text', text: lines.filter((l) => l !== undefined).join('\n').trimEnd() }],
    isError: true,
    structuredContent: env as unknown as Record<string, unknown>,
  };
}

// A backend HTTP error whose body is NOT the platform error envelope
// (`{success:false, error:{...}}`): a gateway or framework layer answered
// before any controller ran. Live case 2026-08-21: a Laravel 422 minted during
// auth resolution (raw `{message, errors}` body) fell through to
// renderSuccess, the caller read it as a tool-argument problem, and the wide
// event logged ok:true. Never a success. Name the layer honestly so the model
// does not go debugging its arguments, and surface what the body did say.
export function httpErrorResult(
  ctx: DispatchContext,
  status: number,
  body: unknown,
): ToolResult {
  const b = (body ?? {}) as { message?: unknown; errors?: unknown };
  const lines: string[] = [
    `${ctx.tool.name} received HTTP ${status} outside the tool's own contract (no MCP error envelope).`,
    'This usually comes from an infrastructure or middleware layer, not from the tool arguments.',
  ];
  if (typeof b.message === 'string' && b.message !== '') lines.push(b.message);
  // Laravel's validation shape ({field: [messages]}) is the known offender;
  // flatten it so the actual reason is readable.
  if (b.errors && typeof b.errors === 'object') {
    for (const [field, fieldMessages] of Object.entries(b.errors as Record<string, unknown>)) {
      for (const m of Array.isArray(fieldMessages) ? fieldMessages : [fieldMessages]) {
        lines.push(`  • ${field}: ${typeof m === 'string' ? m : JSON.stringify(m)}`);
      }
    }
  }
  lines.push(
    status >= 500
      ? (ctx.tool.writeReceipt?.advice ?? 'Server-side failure: a retry may help; if it persists, report it with the body above.')
      : 'Rewording the arguments will not fix this; report it with the body above if it is not a header/credential problem on your side.',
  );
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    isError: true,
    structuredContent: body && typeof body === 'object' ? (body as Record<string, unknown>) : { body },
  };
}

export function transportErrorResult(
  ctx: DispatchContext,
  err: { reason: string; status?: number; detail: string },
): ToolResult {
  const lines = [
    `${ctx.tool.name} could not reach the backend (${err.reason}).`,
  ];
  if (err.status) lines.push(`HTTP ${err.status}.`);
  if (err.reason === 'timeout') lines.push(...timeoutAdvice(ctx));
  else lines.push(ctx.tool.writeReceipt?.advice ?? 'This is a transport/gateway problem, not a bad request. Retry shortly.');
  if (err.detail) lines.push(`detail: ${err.detail.slice(0, 300)}`);
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    isError: true,
  };
}

// A timeout is THIS server giving up on the wait, not the backend refusing:
// the call may have completed on the backend, spent its budget and stored its
// result. Until 2026-09-28 every timeout said "retry", and a scrape that had
// completed was re-run at a second slot, which for a send would have been a
// second message (the MCP audit report, 17.09 item 15). A read repeats safely;
// a write is told how to find out what landed before repeating it.
function timeoutAdvice(ctx: DispatchContext): string[] {
  const { tool, args } = ctx;
  if (tool.annotations.readOnlyHint) {
    return ['The request timed out. A read repeats safely: retry, or narrow the query.'];
  }
  const lines = [
    'The request timed out at this server, not at the backend: the backend may have completed the call ' +
      'and spent its budget, so do not repeat it blindly.',
  ];
  if (tool.sentCheck) {
    lines.push(...sentCheckAdvice(tool, args, ctx.teamSidOverride));
  } else if ('idempotency_key' in (tool.inputSchema.shape ?? {})) {
    const key = args.idempotency_key;
    lines.push(
      typeof key === 'string' && key !== ''
        ? `Retry with the SAME idempotency_key (${key}): the replay returns the stored row instead of running again.`
        : 'Before repeating, read the newest data request of the account (search_data_requests, newest first) and take ' +
            'its result if it completed. Pass an idempotency_key on every attempt from now on: a replay with the same key ' +
            'returns the stored row instead of running again.',
    );
  } else {
    lines.push(tool.writeReceipt?.advice ??
      "Check first what landed (the account's activity log, or the row this call would have created) and repeat " +
        'only when nothing did.',
    );
  }
  return lines;
}

// A keyed send in doubt is a question its own tool answers, so the answer names
// that call with the send's own key (2026-11-11). Until then the timeout said
// "do not repeat it blindly" and pointed a send_ tool at the thread, which a
// connection request does not have and a post is not in; a 13 MB video post
// published after 34.7 s while its caller read a timeout, and only
// check_linkedin_posting_sent said it was out (2026-11-10).
function sentCheckAdvice(tool: ToolDefinition, args: Record<string, unknown>, team?: string | null): string[] {
  const check = tool.sentCheck!;
  // The account the send ran on, by the field this service names it with.
  const accountKey = check.accountKey ?? 'linkedin_account_sid';
  const activityLogTool = check.activityLogTool ?? 'search_linkedin_account_activity_log';
  const inTeam = typeof team === 'string' && team !== '' ? ` in team ${team}, as this send ran` : '';
  const key = args.client_reference;
  if (typeof key === 'string' && key !== '') {
    const call: Record<string, unknown> = { [accountKey]: args[accountKey], client_reference: key, ...check.args };
    // What the send said in a header the check says too (route.headerParams):
    // an email send names its server there, and a check that left it out would
    // ask another server, which holds neither the mailbox nor the send.
    for (const bound of Object.values(tool.route.headerParams ?? {})) {
      if (typeof args[bound] === 'string' && args[bound] !== '') call[bound] = args[bound];
    }
    return [
      `Ask ${check.tool} with ${JSON.stringify(call)}${inTeam}: it answers what this send came to without sending ` +
        '(sent, in_flight, unknown with retry_after, not_sent). Send again only on not_sent, as the same request ' +
        'under the same client_reference: a repeat under the key is answered with the first send, never sent twice.',
    ];
  }
  return [
    `This send carried no client_reference, so ${check.tool} has nothing to ask it by. Before repeating it, read ` +
      `what the account did: ${activityLogTool} for its ${accountKey}${inTeam}, newest ` +
      'first, lists the attempt and its status. Give every send a client_reference from now on: ' +
      `${check.tool} answers by it, and a repeat under the key is never sent twice.`,
  ];
}
