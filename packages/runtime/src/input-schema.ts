import { z } from 'zod';
import { UsageMetaSchema } from '@gtm/mcp-shared';
import { type FieldFault, noteFailure } from './failure-note';
import { asMeant, FILTER_LEGEND, fieldOf, fieldsOf, hasOperatorFilter, inputSignature, operatorsOf } from './input-signature';
import type { ToolDefinition, ToolResult } from './types';

// The ONE definition of "what this tool accepts", used by both entry points: a
// domain mount and the unified /mcp facade both advertise registeredShape() and
// both read a call through parseArguments() before anything runs. Without it every
// bound the inputSchema states (page_size caps, sid prefixes, sort-column enums)
// would hold on one URL and mean nothing on the other, and an off-contract sort
// column would reach the backend and come back a 500 instead of a 422.
//
// Until 2026-12-22 a domain mount left the parse to the SDK, which words a refusal
// its own way (a dump of Zod issues, no envelope, no reason for the log), so one
// wrong call read differently on the two URLs.

/** What reading a call takes to know of a tool. The facade's own meta-tools are described by it too. */
export type CallShape = Pick<ToolDefinition, 'name' | 'inputSchema' | 'dangerous' | 'restOnlyInputs'>;

const COMMIT_TOKEN = z
  .string()
  .optional()
  .describe(
    'Confirmation token from the preview step. Omit on the first call to get a preview; pass the returned token (with identical args) to execute.',
  );

/**
 * The team-scope override, advertised in exactly ONE contract: the facade's
 * `call_tool` (top level, next to `name`/`arguments`). Deliberately NOT
 * injected into per-tool schemas - the platform doctrine is that a tool's
 * team comes from the token, never from its arguments, and the advertised
 * contracts must keep saying so. Domain mounts switch teams via the
 * `Team-SID` header instead (per connection).
 */
export const TeamSidOverride = z
  .string()
  .length(18)
  .startsWith('ts_tm_')
  .describe(
    'Run this call in another of your teams. The edge exchanges the request token for a sibling installation token (RFC 8693); the OAuth grant must cover that team and you must be a live member. Omit to act in the token team (see meta.team_sid on any response).',
  );

/**
 * Whether the tool's OWN contract has a `team_sid` body field (e.g.
 * create_api_key keys a new api-key to a team). The facade never lifts the
 * field out of those tools' arguments - it is entity data and reaches the
 * backend as declared.
 */
export function toolOwnsTeamSid(tool: ToolDefinition): boolean {
  return 'team_sid' in tool.inputSchema.shape;
}

/**
 * The tool's own inputSchema shape, minus the fields that are REST only
 * (`restOnlyInputs`: a password or a key the route takes and a model must never
 * carry), plus `commit_token` on dangerous tools. The gate field is added here
 * rather than in the entity files so it stays consistent and the entity files
 * stay clean; the REST-only fields are dropped here so neither entry point can
 * advertise or accept one.
 */
export function registeredShape(tool: CallShape): z.ZodRawShape {
  let shape: z.ZodRawShape = tool.inputSchema.shape;
  if (tool.restOnlyInputs?.length) {
    const hidden = new Set(tool.restOnlyInputs);
    shape = Object.fromEntries(Object.entries(shape).filter(([key]) => !hidden.has(key)));
  }
  return tool.dangerous ? { ...shape, commit_token: COMMIT_TOKEN } : shape;
}

/**
 * The same contract as a parseable object, for callers that hold the args:
 * STRICT at every level. Zod objects strip unknown keys by default, so until
 * 2026-09-16 both entry points dropped a misspelled or mis-shaped key in
 * silence: `filter: {"linkedin_account_sid.eq": "..."}` (the dotted shorthand
 * an older description showed) parsed to an EMPTY filter, a top-level `q`
 * vanished, and the call succeeded against the whole team's rows with
 * applied_filters {} (the MCP audit report, items 1 and 2). An unknown key is
 * now the 422 the backend itself would answer, with a hint naming the shape.
 * Objects declared `.passthrough()` keep it: those are the free-form bodies
 * (custom request payloads, step args) whose keys are the caller's to choose.
 */
export function callableSchema(tool: CallShape): z.AnyZodObject {
  let schema = CALLABLE.get(tool);
  if (!schema) {
    schema = deepStrict(z.object(registeredShape(tool))) as z.AnyZodObject;
    CALLABLE.set(tool, schema);
  }
  return schema;
}

const CALLABLE = new WeakMap<CallShape, z.AnyZodObject>();

/** Rebuild a schema so every strip-mode object under it refuses unknown keys. */
export function deepStrict<T extends z.ZodTypeAny>(schema: T): T {
  const def = schema._def as unknown as { typeName?: string } & Record<string, unknown>;
  switch (def.typeName) {
    case z.ZodFirstPartyTypeKind.ZodObject: {
      const object = schema as unknown as z.AnyZodObject;
      if (object._def.unknownKeys === 'passthrough') return schema;
      const shape: z.ZodRawShape = {};
      for (const [key, value] of Object.entries(object.shape as z.ZodRawShape)) shape[key] = deepStrict(value);
      return new z.ZodObject({ ...object._def, shape: () => shape, unknownKeys: 'strict' }) as unknown as T;
    }
    case z.ZodFirstPartyTypeKind.ZodOptional:
    case z.ZodFirstPartyTypeKind.ZodNullable:
      return new (schema.constructor as new (d: unknown) => T)({ ...def, innerType: deepStrict(def.innerType as z.ZodTypeAny) });
    case z.ZodFirstPartyTypeKind.ZodDefault:
      return new z.ZodDefault({ ...(def as unknown as z.ZodDefaultDef), innerType: deepStrict(def.innerType as z.ZodTypeAny) }) as unknown as T;
    case z.ZodFirstPartyTypeKind.ZodEffects:
      return new z.ZodEffects({ ...(def as unknown as z.ZodEffectsDef), schema: deepStrict(def.schema as z.ZodTypeAny) }) as unknown as T;
    case z.ZodFirstPartyTypeKind.ZodArray:
      return new z.ZodArray({ ...(def as unknown as z.ZodArrayDef), type: deepStrict(def.type as z.ZodTypeAny) }) as unknown as T;
    case z.ZodFirstPartyTypeKind.ZodUnion:
      return new z.ZodUnion({ ...(def as unknown as z.ZodUnionDef), options: (def.options as z.ZodTypeAny[]).map(deepStrict) as never }) as unknown as T;
    case z.ZodFirstPartyTypeKind.ZodDiscriminatedUnion: {
      const d = def as unknown as z.ZodDiscriminatedUnionDef<string>;
      return z.discriminatedUnion(d.discriminator, d.options.map((o) => deepStrict(o)) as never) as unknown as T;
    }
    case z.ZodFirstPartyTypeKind.ZodIntersection:
      return new z.ZodIntersection({ ...(def as unknown as z.ZodIntersectionDef), left: deepStrict(def.left as z.ZodTypeAny), right: deepStrict(def.right as z.ZodTypeAny) }) as unknown as T;
    case z.ZodFirstPartyTypeKind.ZodRecord:
      return new z.ZodRecord({ ...(def as unknown as z.ZodRecordDef), valueType: deepStrict(def.valueType as z.ZodTypeAny) }) as unknown as T;
    default:
      return schema;
  }
}

/** The fields of the tool's filter, or null when it takes none. */
const filterFields = (tool: CallShape): z.ZodRawShape | null => fieldsOf(fieldOf(registeredShape(tool), 'filter'));

/** Whether a key a caller wrote is one of the tool's: a parameter, or a field of its filter. */
export const isKeyOf = (tool: CallShape, key: string): boolean =>
  (fieldOf(registeredShape(tool), key) ?? fieldOf(filterFields(tool), key)) !== undefined;

/** What of a call is read as it was meant, not as it was written. */
interface Reading {
  /** Null stays where it stands: it can be the value. */
  keepNull: boolean;
  /** An object, a list, a number or a boolean may come as JSON text. */
  readText: boolean;
}

/** How a call that only asks is read. */
const AS_MEANT: Reading = { keepNull: false, readText: true };

/**
 * A set of arguments as its caller meant it (asMeant), without what says nothing:
 *
 *  - null for a parameter that may be left out, unless `keepNull`. Only at this level:
 *    in a filter a service drops the field that holds one and answers every row;
 *  - a usage envelope that does not fit its schema. It is analytics and goes to no
 *    service, so a goal written too long costs the goal and not the call.
 */
export function argumentsMeant(shape: z.ZodRawShape, raw: Record<string, unknown>, { keepNull, readText } = AS_MEANT): Record<string, unknown> {
  const args = Object.entries(raw).map(([name, value]) => [name, asMeant(fieldOf(shape, name), value, readText)] as const);
  return Object.fromEntries(args.filter(([name, value]) => {
    if (name === '_meta') return UsageMetaSchema.safeParse(value).success;
    const field = fieldOf(shape, name);
    return keepNull || value !== null || !field || !field.isOptional() || field.isNullable();
  }));
}

/** The verbs that write fields. */
const EDITS = /(^|_)(update|edit|set|change|correct)_/;

/**
 * The call with the services' own shorthands written out the way the schema has
 * them. The services take these shapes (McpFormRequest and FilterOp of the common
 * lib) and no advertised schema shows them, so until 2026-12-22 this server refused
 * calls the API behind it answers:
 *
 *  - `limit` is the old name of `page_size`, which wins when both come;
 *  - a bare value in a filter field (asMeant);
 *  - null for a parameter that may be left out (argumentsMeant). Not on an edit, where
 *    null can be the value, nor on a mass action, where the list left out means every row;
 *  - a value written as JSON text, on a tool that only reads. A write is taken as it
 *    stands: a host that asks the person first reads the write out of its arguments
 *    (outsideArgumentsRefusal), and of a text it would see nothing to ask about.
 */
function spelledOut(tool: ToolDefinition, raw: Record<string, unknown>): Record<string, unknown> {
  const shape = registeredShape(tool);
  let args = raw;
  if (Object.hasOwn(args, 'limit') && !fieldOf(shape, 'limit') && fieldOf(shape, 'page_size')) {
    const { limit, ...rest } = args;
    args = { ...rest, page_size: rest.page_size ?? limit };
  }
  return argumentsMeant(shape, args, { keepNull: EDITS.test(tool.name) || tool.massAction === true, readText: tool.annotations.readOnlyHint });
}

export type ParsedArguments = { ok: true; args: Record<string, unknown> } | { ok: false; refusal: ToolResult };

/**
 * One call's arguments as the tool takes them, or the refusal to answer it with.
 * Both entry points read a call through here, before anything runs: a malformed one
 * costs no preview round trip, no commit-token write and no backend hop.
 */
export function parseArguments(tool: ToolDefinition, raw: Record<string, unknown> = {}): ParsedArguments {
  const parsed = callableSchema(tool).safeParse(spelledOut(tool, raw));
  return parsed.success ? { ok: true, args: parsed.data } : { ok: false, refusal: validationFailedResult(tool, parsed.error) };
}

// What an unknown key most likely meant, so the 422 repairs itself in one
// turn. Dotted `field.op` keys are the shorthand older descriptions used to
// print; a filter field at the top level is the filter placed one level too high.
const TOOL_KEY_HINTS: Record<string, Record<string, string>> = {
  update_linkedin_account_smart_limit: {
    smart_limits_enabled: 'the account-wide switch is not a limit-row field: call set_linkedin_account_smart_limits with {"enabled": true|false}',
  },
  get_kb_article: {
    article_id: 'the article is named by id: write {"id": "<article_id of the search_knowledge row>"}',
  },
};

export function unknownKeyHint(tool: CallShape, path: PropertyKey[], key: string): string {
  const specific = TOOL_KEY_HINTS[tool.name]?.[key];
  if (specific) return `unknown key "${key}": ${specific}`;
  if (path.length === 0 && tool.restOnlyInputs?.includes(key)) {
    return `unknown key "${key}": the REST route takes it and this tool does not, because a secret never passes through a model; leave it out`;
  }
  const dotted = /^([A-Za-z0-9_]+)\.([a-z_]+)$/.exec(key);
  if (dotted) {
    const [, field, op] = dotted;
    const where = path.length === 0 ? 'filter' : path.join('.');
    return `unknown key "${key}": filters are nested objects, not dotted keys; write ${where}: {"${field}": {"${op}": <value>}}`;
  }
  const inFilter = path.length === 0 ? fieldOf(filterFields(tool), key) : undefined;
  if (inFilter) {
    const operators = operatorsOf(inFilter);
    const value = operators ? `{"${operators.includes('eq') ? 'eq' : operators[0]}": <value>}` : key === 'q' ? '"<text>"' : '<value>';
    return `unknown key "${key}": it is a filter field, write filter: {"${key}": ${value}}`;
  }
  if (key === 'q') return `unknown key "q": ${tool.name} has no text search; filter by its fields`;
  return `unknown key "${key}": not ${path.length === 0 ? 'a parameter' : `a field of ${path.join('.')}`} of ${tool.name}; drop or rename it`;
}

/** What to write in a filter field whose wrong shape already says what was meant. */
function filterHint(tool: CallShape, issue: z.ZodIssue): string {
  if (issue.code !== 'invalid_type' || issue.path.length !== 2 || issue.path[0] !== 'filter') return '';
  const operators = operatorsOf(fieldOf(filterFields(tool), String(issue.path[1])));
  if (issue.received === 'array' && operators?.includes('in')) return '; for any of several values write {"in": [...]}';
  if (issue.received === 'string' && operators?.includes('eq')) return '; an empty value is no filter, leave the field out';
  if (issue.received === 'null' && operators) return operators.includes('is_null') ? '; for an empty one write {"is_null": true}' : '; leave the field out';
  return '';
}

/** The rule an issue names in the log. A type mismatch says what came, which is a type and never a value. */
function ruleOf(issue: z.ZodIssue): string {
  if (issue.code !== 'invalid_type') return issue.code;
  return issue.received === 'undefined' ? 'required' : `invalid_type(${issue.received})`;
}

/** One thing wrong with a call: what the caller reads of it, and what the log does. */
interface LocalRefusal {
  field: string;
  rule: string;
  message: string;
  fault: FieldFault;
}

/** A Zod failure as the refusal of the call (localValidationFailed). */
export function validationFailedResult(tool: CallShape, error: z.ZodError, note?: string): ToolResult {
  const refusals = error.issues.flatMap((issue): LocalRefusal[] => {
    const field = issue.path.length ? issue.path.join('.') : '(root)';
    if (issue.code === 'unrecognized_keys') {
      return issue.keys.map((key) => ({
        field,
        rule: 'unknown_key',
        message: unknownKeyHint(tool, issue.path, key),
        fault: { path: [...issue.path, key], rule: 'unknown_key' },
      }));
    }
    return [{ field, rule: issue.code, message: `${issue.message}${filterHint(tool, issue)}`, fault: { path: issue.path, rule: ruleOf(issue) } }];
  });
  return localValidationFailed(tool, refusals, note);
}

/**
 * A call of a tool that changes something, whose arguments stand in part or whole
 * outside the `arguments` object of call_tool: `keys` beside `name`, or all of them as
 * JSON text (`asText`). Refused, though what was meant is plain: a host that asks the
 * person before a write reads the write out of that object. A commit_token it could not
 * see there would pass for a harmless preview call, and the delete behind it would run
 * on nobody's yes. null when everything stands inside.
 */
export function outsideArgumentsRefusal(tool: ToolDefinition, keys: string[], asText: boolean): ToolResult | null {
  const refusals = keys.map((key): LocalRefusal => ({
    field: key,
    rule: 'outside_arguments',
    message: 'it stands beside "name"; a tool that changes something takes it inside "arguments" alone',
    fault: { path: [key], rule: 'outside_arguments' },
  }));
  if (asText) {
    refusals.push({
      field: 'arguments',
      rule: 'invalid_type',
      message: 'Expected object, received string: a tool that changes something takes no JSON text here',
      fault: { path: ['arguments'], rule: 'invalid_type(string)' },
    });
  }
  return refusals.length > 0 ? localValidationFailed(tool, refusals) : null;
}

/**
 * A call refused here, rendered as the backend's own validation_failed envelope
 * (McpException::render). Same code, same field_errors shape and the same
 * prose as the `validation_failed` branch of error-map.ts, so an agent cannot
 * tell a locally rejected call from a backend-rejected one and needs no second
 * recovery strategy. `context.source` is the one field that differs, so a
 * caller CAN tell them apart without parsing prose.
 *
 * The refusal carries the arguments the tool takes (2026-12-22). It used to send
 * the agent back to a listing that named the parameters and not their shape, and
 * an agent refused once was refused again nearly as often as one calling the tool
 * for the first time.
 */
function localValidationFailed(tool: CallShape, refusals: LocalRefusal[], note?: string): ToolResult {
  const fieldErrors: Record<string, Array<{ rule: string; message: string }>> = {};
  const lines = [`Validation failed for ${tool.name}:`];
  for (const { field, rule, message } of refusals) {
    (fieldErrors[field] ??= []).push({ rule, message });
    lines.push(`  • ${field}: ${message} [${rule}]`);
  }
  noteFailure({ reason: 'invalid_arguments', fields: refusals.map(({ fault }) => fault) });

  const shape = registeredShape(tool);
  const suggestion = [
    `Call ${tool.name} again with arguments of this shape: ${inputSignature(shape)}`,
    ...(hasOperatorFilter(shape) ? [FILTER_LEGEND] : []),
    ...(note ? [note] : []),
  ].join('\n');
  lines.push('Nothing was sent to the backend.', suggestion);

  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    isError: true,
    structuredContent: {
      success: false,
      error: {
        code: 'validation_failed',
        message: `The arguments do not match the schema of ${tool.name}.`,
        recoverable: true,
        suggestion,
        field_errors: fieldErrors,
        context: { source: 'mcp_runtime', tool: tool.name },
      },
    },
  };
}
