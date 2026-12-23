import { AsyncLocalStorage } from 'node:async_hooks';
import { collectNames } from './input-signature';
import type { Registry } from './registry';

// Why one JSON-RPC message was not answered with what it asked for, in a word a
// log can be counted by: the `reason` of the wide event the worker writes per
// message (apps/worker/src/index.ts), with `code` and `fields` beside it.
//
// Why (2026-12-22): the event said `ok: false` and nothing else. A call refused in
// this worker reaches no backend, so no other log held it either, and what was wrong
// with such calls could only be worked out by elimination from the names of the tools.
//
// The place that refuses a call notes why, beside the answer it builds. The
// renderers (error-map.ts) do not: one renderer serves a backend's refusal and one
// minted here. A refusal nobody noted still goes out with a reason, `unexplained`;
// failure-note.test.ts holds every file that refuses a call to a note.

export type FailureReason =
  /** The arguments do not fit the tool's schema. `fields` names each field and the rule it broke. */
  | 'invalid_arguments'
  /** No tool of that name is served here. */
  | 'unknown_tool'
  /** No toolset of that id is served here. */
  | 'unknown_toolset'
  /** The tool exists and this address does not serve it. `code` says why. */
  | 'tool_not_served'
  /** A tool the registry marks as planned (stub_501), answered in the worker. */
  | 'not_implemented'
  /** This server's own limit. A service's 429 is backend_4xx, with the service's code. */
  | 'rate_limited'
  /** The team the call named cannot be acted in. `code` says who refused it, or why. */
  | 'team_refused'
  /** The token exchange for that team did not answer. */
  | 'team_switch_failed'
  /** The commit_token was not accepted. `code` is the preview gate's verdict. */
  | 'commit_token_refused'
  /** The preview gate cannot run here: no secret, no store, or the store failed. */
  | 'preview_gate_unavailable'
  /** An answer that no page size makes fit the answer budget. */
  | 'answer_too_large'
  /** The backend answered, and its answer does not prove the write happened (writeReceipt). */
  | 'write_not_confirmed'
  /** The backend refused the call, or failed. `code` is its envelope's code, else http_<status>. */
  | 'backend_4xx'
  | 'backend_5xx'
  /** No usable answer came back: the fuse fired, the fetch threw, or the body was not JSON. */
  | 'backend_timeout'
  | 'backend_unreachable'
  | 'backend_unreadable'
  /** A tool that runs in this worker refused or failed. */
  | 'tool_failed'
  /** This worker's own code threw, or a message came that the SDK could not read (it answers -32603 to both). */
  | 'internal_error'
  /** JSON-RPC: not a request, or params that do not fit the method. */
  | 'invalid_request'
  | 'invalid_params'
  /** JSON-RPC: a method this server does not serve. An answer, not a failure (outcomeOf). */
  | 'method_not_found'
  | 'unexplained';

/** One field of a refused call: where it sits, and the rule it broke. Never what it held. */
export interface FieldFault {
  path: ReadonlyArray<string | number>;
  rule: string;
}

export interface FailureNote {
  reason: FailureReason;
  /** The narrower word of whoever refused: a service's error code, the preview gate's verdict. */
  code?: string;
  fields?: FieldFault[];
}

const storage = new AsyncLocalStorage<{ note: FailureNote | null }>();

/**
 * Runs `fn` with a note of its own. One per JSON-RPC message, for the reason
 * backend-calls.ts gives: concurrent requests of one isolate never see each
 * other's.
 */
export async function withFailureNote<T>(fn: () => Promise<T>): Promise<{ result: T; note: FailureNote | null }> {
  const cell: { note: FailureNote | null } = { note: null };
  const result = await storage.run(cell, fn);
  return { result, note: cell.note };
}

/**
 * Notes why the call is refused. The last note stands: a page asked again
 * (size-budget.ts) fails for the second read's reason. Outside withFailureNote (a
 * unit test of one gate) the note goes nowhere.
 */
export function noteFailure(note: FailureNote): void {
  const cell = storage.getStore();
  if (cell) cell.note = note;
}

/** Notes a backend's refusal or failure off its status and the platform's error envelope. */
export function noteBackendFailure(status: number, envelope: unknown): void {
  const error = (envelope as { error?: { code?: unknown; field_errors?: unknown } } | null)?.error;
  noteFailure({
    reason: status >= 500 ? 'backend_5xx' : 'backend_4xx',
    code: typeof error?.code === 'string' && error.code !== '' ? error.code : `http_${status}`,
    fields: envelopeFaults(error?.field_errors),
  });
}

/** `{"filter.status": [{rule, message}]}` of an error envelope, as faults. */
function envelopeFaults(fieldErrors: unknown): FieldFault[] {
  if (!fieldErrors || typeof fieldErrors !== 'object') return [];
  return Object.entries(fieldErrors as Record<string, unknown>).flatMap(([field, errors]) =>
    (Array.isArray(errors) ? errors : [errors]).map((error) => ({
      path: field.split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part)),
      rule: String((error as { rule?: unknown } | null)?.rule ?? ''),
    })),
  );
}

export interface Outcome {
  /** The CALLER's outcome: what it asked for came back. */
  ok: boolean;
  failure: FailureNote | null;
}

const RPC_REASONS: Record<number, FailureReason> = {
  [-32600]: 'invalid_request',
  [-32601]: 'method_not_found',
  [-32602]: 'invalid_params',
};

/**
 * What the answer to one message comes to. A method this server does not serve is
 * answered as the protocol says (-32601), which is what a client's probe asks for:
 * `server/discover` is how a client of the 2026-07-28 revision finds out that it is
 * talking to an earlier server, and it connects right after. So it is `ok`, and its
 * reason still says what it was.
 */
export function outcomeOf(response: unknown, note: FailureNote | null): Outcome {
  const { error, result } = (response ?? {}) as { error?: { code?: unknown }; result?: { isError?: unknown } };
  if (error) {
    const reason = RPC_REASONS[Number(error.code)] ?? 'internal_error';
    return { ok: reason === 'method_not_found', failure: { reason } };
  }
  return result?.isError === true ? { ok: false, failure: note ?? { reason: 'unexplained' } } : { ok: true, failure: null };
}

// ── What may be written down ─────────────────────────────────────────────────
// The arguments of a call are the customer's data and stay unlogged, and a key the
// caller made up is as much the caller's text as a value is. So a name is written
// only when some tool has a parameter of that name, or it is one of the usual wrong
// guesses at one; anything else reads `?`. A rule or a code is written only as a token.

/** The facade's own parameters, and names agents reach for that no tool has: words, so worth reading in a log. */
const OTHER_NAMES: readonly string[] = [
  'arguments', 'commit_token', 'toolset', 'verbose',
  'account_id', 'args', 'counts', 'date_from', 'date_to', 'end_date', 'id', 'ids', 'input', 'like', 'max_results', 'not_in',
  'offset', 'order', 'order_by', 'page_number', 'page_token', 'parameters', 'params', 'per_page', 'post_id', 'post_url',
  'profile_url', 'search', 'search_query', 'sids', 'size', 'sort_by', 'sort_order', 'start_date', 'tool', 'tool_name', 'where',
];

const KNOWN = new WeakMap<Registry, ReadonlySet<string>>();

function knownNames(registry: Registry): ReadonlySet<string> {
  let known = KNOWN.get(registry);
  if (!known) {
    const names = new Set(OTHER_NAMES);
    for (const { tool } of registry.byName.values()) collectNames(tool.inputSchema, names);
    KNOWN.set(registry, (known = names));
  }
  return known;
}

const MAX_FIELDS = 5;
const TOKEN = /^[a-z][a-z0-9_]{0,63}(\([a-z]+\))?$/;

function pathText(path: ReadonlyArray<string | number>, known: ReadonlySet<string>): string {
  let out = '';
  for (const part of path) {
    if (typeof part === 'number') out += '[]';
    else out += `${out === '' ? '' : '.'}${known.has(part) ? part : '?'}`;
  }
  return out || '(root)';
}

export interface FailureLine {
  reason?: FailureReason;
  code?: string;
  fields?: string;
}

/**
 * The failure as the wide event carries it. `fields` is one string,
 * `filter.status:invalid_type(string) sort.field:required`, so a log query groups
 * by it as it stands.
 */
export function failureLine(failure: FailureNote | null, registry: Registry): FailureLine {
  if (!failure) return {};
  const { reason, code, fields = [] } = failure;
  const line: FailureLine = { reason };
  if (code !== undefined && TOKEN.test(code)) line.code = code;
  if (fields.length > 0) {
    const names = knownNames(registry);
    const texts = new Set(fields.map(({ path, rule }) => `${pathText(path, names)}:${TOKEN.test(rule) ? rule : 'invalid'}`));
    line.fields = [...texts].slice(0, MAX_FIELDS).join(' ') + (texts.size > MAX_FIELDS ? ` +${texts.size - MAX_FIELDS}` : '');
  }
  return line;
}
