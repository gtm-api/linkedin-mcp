import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { collectNames, hasOperatorFilter, inputSignature, operatorsOf } from './input-signature';

// The line an agent reads instead of a tool's JSON schema. What it must not do is
// name a shape the schema refuses, so each case is one kind of field the tools use.

const operators = (value: z.ZodTypeAny) => z.object({ eq: value, in: z.array(value) }).partial();

describe('inputSignature', () => {
  it.each<[string, z.ZodRawShape, string]>([
    ['a required and an optional field', { a: z.string(), b: z.boolean().optional() }, '{a: string, b?: boolean}'],
    ['a nullable field', { a: z.string().nullable().optional() }, '{a?: string|null}'],
    ['a default, which may be left out', { a: z.string().default('x') }, '{a?: string}'],
    ['a refined field', { a: z.string().refine(() => true) }, '{a: string}'],
    ['a sid prefix', { a: z.string().length(18).startsWith('ln_ac_') }, '{a: "ln_ac_..."}'],
    ['the values of an enum', { a: z.enum(['x', 'y']) }, '{a: "x"|"y"}'],
    ['a literal', { a: z.literal('on') }, '{a: "on"}'],
    ['the bounds of a number', { a: z.number().int().min(0).max(200) }, '{a: 0..200}'],
    ['a whole number without both bounds', { a: z.number().int().min(1) }, '{a: integer}'],
    ['a number', { a: z.number() }, '{a: number}'],
    ['a list', { a: z.array(z.string()) }, '{a: string[]}'],
    ['a list of one of several values', { a: z.array(z.enum(['x', 'y'])) }, '{a: ("x"|"y")[]}'],
    ['a list of objects', { a: z.array(z.object({ b: z.string() })) }, '{a: {b: string}[]}'],
    ['a record', { a: z.record(z.unknown()) }, '{a: {<key>: any}}'],
    ['a free-form body', { a: z.object({ b: z.string() }).passthrough() }, '{a: {b: string, ...}}'],
    ['a union', { a: z.union([z.string(), z.number()]) }, '{a: string | number}'],
  ])('writes %s', (_what, shape, text) => {
    expect(inputSignature(shape)).toBe(text);
  });

  it('writes a filter field as its operators over the value they take', () => {
    const filter = z.object({
      status: operators(z.enum(['on', 'off'])),
      sent_at: z.object({ gte: z.string(), lte: z.string(), is_null: z.boolean() }).partial(),
      note: z.object({ is_null: z.boolean() }).partial(),
      q: z.string(),
    }).partial();

    expect(inputSignature({ filter: filter.optional() })).toBe(
      '{filter?: {status?: {eq|in: "on"|"off"}, sent_at?: {gte|lte|is_null: string}, note?: {is_null: boolean}, q?: string}}',
    );
  });

  it('leaves the usage envelope out: it is no argument of the tool', () => {
    expect(inputSignature({ a: z.string(), _meta: z.any().optional() })).toBe('{a: string}');
  });

  it('cuts a long enum and says how many values are left', () => {
    const values = Array.from({ length: 30 }, (_, i) => `v${i}`) as [string, ...string[]];

    const text = inputSignature({ a: z.enum(values) });

    expect(text).toContain('"v23"|(6 more)');
    expect(text).not.toContain('"v24"');
  });

  it('ends on a schema that holds itself', () => {
    type Node = { op: string; of?: Node[] };
    const node: z.ZodType<Node> = z.lazy(() => z.object({ op: z.string(), of: z.array(node).optional() }));

    expect(inputSignature({ filter: node })).toMatch(/^\{filter: \{op: string, of\?: .*\.\.\./);
  });
});

describe('the operators of a filter field', () => {
  it('are read off the field, through its wrappers', () => {
    expect(operatorsOf(operators(z.string()).optional())).toEqual(['eq', 'in']);
    expect(operatorsOf(z.string().optional())).toBeNull();
    expect(operatorsOf(z.object({ from: z.string(), to: z.string() }))).toBeNull();
    expect(operatorsOf(undefined)).toBeNull();
  });

  it('say whether a listing needs the legend', () => {
    expect(hasOperatorFilter({ filter: z.object({ status: operators(z.string()) }).partial().optional() })).toBe(true);
    expect(hasOperatorFilter({ filter: z.object({ q: z.string() }).optional() })).toBe(false);
    expect(hasOperatorFilter({ sid: z.string() })).toBe(false);
  });
});

describe('collectNames', () => {
  it('finds every property name, however deep, and ends on a schema that holds itself', () => {
    type Node = { op: string; of?: Node[] };
    const node: z.ZodType<Node> = z.lazy(() => z.object({ op: z.string(), of: z.array(node).optional() }));
    const names = new Set<string>();

    collectNames(z.object({ filter: z.object({ status: operators(z.string()) }).optional(), rule: z.union([node, z.null()]) }), names);

    expect([...names].sort()).toEqual(['eq', 'filter', 'in', 'of', 'op', 'rule', 'status']);
  });
});
