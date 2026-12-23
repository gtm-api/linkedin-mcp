import { z } from 'zod';

// A tool's arguments on one line, read off its input schema:
//
//   {filter?: {type?: {eq|in: "inbox"|"outbox"}, sent_at?: {gte|lte: string}}, page_size?: 0..200}
//
// A name with `?` may be left out. A filter field is an object keyed by its
// operator, so its operators stand where the key does. This is what an agent on the
// unified endpoint reads before a call (get_toolset_tools) and after a refused one
// (validationFailedResult): the JSON schema of the same arguments is nine times as
// long, and tools/list, the one place it is advertised, is not on that path.

const Kind = z.ZodFirstPartyTypeKind;
type Def = Record<string, unknown> & { typeName?: z.ZodFirstPartyTypeKind };
const defOf = (schema: z.ZodTypeAny): Def => schema._def as Def;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A field of a shape by a name the caller chose: an own field, never `constructor` or `__proto__`. */
export const fieldOf = (shape: z.ZodRawShape | null, name: string): z.ZodTypeAny | undefined =>
  shape && Object.hasOwn(shape, name) ? shape[name] : undefined;

/** Core\Filters\FilterOp's operators. */
const OPERATORS: ReadonlySet<string> = new Set(['eq', 'ne', 'in', 'nin', 'gte', 'lte', 'gt', 'lt', 'is_null']);

const MAX_DEPTH = 8;
const MAX_VALUES = 24;

/** What the shorthand of a filter field stands for, said once beside a signature that has one. */
export const FILTER_LEGEND =
  'A filter field is an object keyed by its operator: {"eq": value}, {"in": [value, ...]}, {"gte": value, "lt": value}, {"is_null": true}.';

/** The schema one wrapper further in (optional, nullable, a default, a refinement), or null when it is no wrapper. */
function inside(schema: z.ZodTypeAny): z.ZodTypeAny | null {
  const def = defOf(schema);
  switch (def.typeName) {
    case Kind.ZodOptional:
    case Kind.ZodNullable:
    case Kind.ZodDefault:
    case Kind.ZodCatch:
    case Kind.ZodReadonly:
      return def.innerType as z.ZodTypeAny;
    case Kind.ZodEffects:
      return def.schema as z.ZodTypeAny;
    case Kind.ZodBranded:
      return def.type as z.ZodTypeAny;
    case Kind.ZodPipeline:
      return def.in as z.ZodTypeAny;
    case Kind.ZodLazy:
      return (def.getter as () => z.ZodTypeAny)();
    default:
      return null;
  }
}

function unwrapped(schema: z.ZodTypeAny): z.ZodTypeAny {
  const inner = inside(schema);
  return inner ? unwrapped(inner) : schema;
}

/** The fields of an object schema, or null when the schema is no object. */
export function fieldsOf(schema: z.ZodTypeAny | undefined): z.ZodRawShape | null {
  const inner = schema && unwrapped(schema);
  return inner && defOf(inner).typeName === Kind.ZodObject ? ((inner as z.AnyZodObject).shape as z.ZodRawShape) : null;
}

/** The one JavaScript type a schema takes, a list being an `object`, or null where text fits or several types do. */
function typeTaken(schema: z.ZodTypeAny): 'object' | 'number' | 'boolean' | null {
  const def = defOf(unwrapped(schema));
  switch (def.typeName) {
    case Kind.ZodObject:
    case Kind.ZodArray:
    case Kind.ZodTuple:
    case Kind.ZodRecord:
    case Kind.ZodDiscriminatedUnion:
    case Kind.ZodIntersection:
      return 'object';
    case Kind.ZodNumber:
      return 'number';
    case Kind.ZodBoolean:
      return 'boolean';
    case Kind.ZodUnion: {
      const taken = new Set((def.options as z.ZodTypeAny[]).map(typeTaken));
      return taken.size === 1 ? [...taken][0] : null;
    }
    default:
      return null;
  }
}

/** Text read as the JSON it spells, or the text itself when it spells nothing of the type asked for. */
function spelt(text: string, type: 'object' | 'number' | 'boolean'): unknown {
  try {
    const value: unknown = JSON.parse(text);
    // A number is read only when nothing of it is lost: an id past 2^53 stays the text it is.
    return typeof value === type && (type !== 'number' || String(value) === text) ? value : text;
  } catch {
    return text;
  }
}

/**
 * A value as its caller meant it, by the schema it is for. Two shapes are read here:
 *
 *  - with `readText`, text that spells an object, a list, a number or a boolean, where
 *    the schema takes no text. Some clients write every nested value as JSON text, and
 *    the official Python SDK reads it the same way;
 *  - a bare value in a filter field, which is the field's `eq`: {"status": "failed"}.
 *    Not an empty one: a service drops such a field in silence and answers every row.
 *
 * Text is never touched where text fits, so nothing a person wrote can change.
 */
export function asMeant(schema: z.ZodTypeAny | undefined, given: unknown, readText: boolean): unknown {
  if (!schema) return given;
  const type = readText && typeof given === 'string' ? typeTaken(schema) : null;
  const value = type ? spelt(given as string, type) : given;

  const bare = ['string', 'number', 'boolean'].includes(typeof value) && value !== '';
  if (bare && operatorsOf(schema)?.includes('eq')) return asMeant(schema, { eq: value }, readText);

  const fields = fieldsOf(schema);
  if (fields && isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, asMeant(fieldOf(fields, name), inner, readText)]));
  }
  const def = defOf(unwrapped(schema));
  if (def.typeName === Kind.ZodArray && Array.isArray(value)) return value.map((item) => asMeant(def.type as z.ZodTypeAny, item, readText));
  return value;
}

/** The operators a filter field takes, or null when the field is no operator object (`q`, a flag). */
export function operatorsOf(schema: z.ZodTypeAny | undefined): string[] | null {
  const keys = Object.keys(fieldsOf(schema) ?? {});
  return keys.length > 0 && keys.every((key) => OPERATORS.has(key)) ? keys : null;
}

function operatorText(shape: z.ZodRawShape, operators: string[], depth: number): string {
  const single = operators.find((op) => op !== 'in' && op !== 'nin' && op !== 'is_null');
  const list = operators.find((op) => op === 'in' || op === 'nin');
  const value = single ? shape[single] : list ? (defOf(unwrapped(shape[list])).type as z.ZodTypeAny) : z.boolean();
  return `{${operators.join('|')}: ${typeText(value, depth + 1)}}`;
}

function numberText(def: Def): string {
  const checks = (def.checks ?? []) as Array<{ kind: string; value?: number }>;
  const bound = (kind: string) => checks.find((check) => check.kind === kind)?.value;
  const [min, max] = [bound('min'), bound('max')];
  if (min !== undefined && max !== undefined) return `${min}..${max}`;
  return checks.some((check) => check.kind === 'int') ? 'integer' : 'number';
}

function valuesText(values: unknown[]): string {
  const shown = values.slice(0, MAX_VALUES).map((value) => JSON.stringify(value)).join('|');
  return values.length > MAX_VALUES ? `${shown}|(${values.length - MAX_VALUES} more)` : shown;
}

function typeText(schema: z.ZodTypeAny, depth: number): string {
  if (depth > MAX_DEPTH) return '...';
  const def = defOf(schema);
  switch (def.typeName) {
    case Kind.ZodNullable:
      return `${typeText(def.innerType as z.ZodTypeAny, depth)}|null`;
    case Kind.ZodString: {
      const prefix = (def.checks as Array<{ kind: string; value?: string }>).find((check) => check.kind === 'startsWith');
      return prefix ? `"${prefix.value}..."` : 'string';
    }
    case Kind.ZodNumber:
      return numberText(def);
    case Kind.ZodBoolean:
      return 'boolean';
    case Kind.ZodNull:
      return 'null';
    case Kind.ZodLiteral:
      return JSON.stringify(def.value);
    case Kind.ZodEnum:
      return valuesText(def.values as unknown[]);
    case Kind.ZodNativeEnum:
      return valuesText(Object.values(def.values as Record<string, unknown>));
    case Kind.ZodArray: {
      const item = typeText(def.type as z.ZodTypeAny, depth + 1);
      return /[| ]/.test(item) && !/^\{.*\}$/.test(item) ? `(${item})[]` : `${item}[]`;
    }
    case Kind.ZodTuple:
      return `[${(def.items as z.ZodTypeAny[]).map((item) => typeText(item, depth + 1)).join(', ')}]`;
    case Kind.ZodRecord:
      return `{<key>: ${typeText(def.valueType as z.ZodTypeAny, depth + 1)}}`;
    case Kind.ZodUnion:
    case Kind.ZodDiscriminatedUnion:
      return [...new Set((def.options as z.ZodTypeAny[]).map((option) => typeText(option, depth + 1)))].join(' | ');
    case Kind.ZodIntersection:
      return `${typeText(def.left as z.ZodTypeAny, depth)} & ${typeText(def.right as z.ZodTypeAny, depth)}`;
    case Kind.ZodObject: {
      const shape = (schema as z.AnyZodObject).shape as z.ZodRawShape;
      const operators = operatorsOf(schema);
      return operators ? operatorText(shape, operators, depth) : objectText(shape, def.unknownKeys === 'passthrough', depth);
    }
    default: {
      const inner = inside(schema);
      // A lazy schema may hold itself, so it goes one level down like an object does.
      return inner ? typeText(inner, def.typeName === Kind.ZodLazy ? depth + 1 : depth) : 'any';
    }
  }
}

function objectText(shape: z.ZodRawShape, open: boolean, depth: number): string {
  const fields = Object.entries(shape).map(([name, field]) => `${name}${field.isOptional() ? '?' : ''}: ${typeText(field, depth + 1)}`);
  return `{${(open ? [...fields, '...'] : fields).join(', ')}}`;
}

/** The signature of a set of arguments. `_meta` is the usage envelope, not an argument of the tool. */
export function inputSignature(shape: z.ZodRawShape): string {
  const { _meta, ...args } = shape;
  return objectText(args, false, 0);
}

/** Whether the arguments include a filter with operator fields, so FILTER_LEGEND has something to say. */
export function hasOperatorFilter(shape: z.ZodRawShape): boolean {
  return Object.values(fieldsOf(shape.filter) ?? {}).some((field) => operatorsOf(field) !== null);
}

/** Every property name of a schema, however deep: the words that are parameters and not a caller's text. */
export function collectNames(schema: z.ZodTypeAny, into: Set<string>, seen = new Set<z.ZodTypeAny>()): void {
  if (seen.has(schema)) return;
  seen.add(schema);
  const visit = (next: unknown) => {
    if (next instanceof z.ZodType) collectNames(next, into, seen);
  };
  const def = defOf(schema);
  if (def.typeName === Kind.ZodObject) {
    for (const [name, field] of Object.entries((schema as z.AnyZodObject).shape as z.ZodRawShape)) {
      into.add(name);
      visit(field);
    }
    return;
  }
  if (def.typeName === Kind.ZodLazy) return visit((def.getter as () => z.ZodTypeAny)());
  for (const part of [def.innerType, def.schema, def.type, def.valueType, def.in, def.out, def.left, def.right, def.rest]) visit(part);
  for (const list of [def.options, def.items]) if (Array.isArray(list)) list.forEach(visit);
}
