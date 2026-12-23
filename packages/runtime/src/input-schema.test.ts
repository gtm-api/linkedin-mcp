import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { UsageMetaSchema } from '@gtm/mcp-shared';
import { withFailureNote } from './failure-note';
import { callableSchema, parseArguments, registeredShape, unknownKeyHint } from './input-schema';
import type { ToolDefinition } from './types';

// restOnlyInputs (2026-11-13): a field the REST route takes and the tool does
// not offer. Both entry points read the tool's contract from this module, so
// dropping the field here is what keeps a password out of tools/list and out of
// a facade call alike.

function tool(over: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: 'reconnect_thing', description: 'd', service: 'email', entity: 'e', mount: 'm',
    route: { service: 'email', method: 'POST', pathTemplate: '/api/things/{sid}/reconnect' },
    operation: 'action', envelope: 'action', availability: 'ga', dangerous: false,
    inputSchema: z.object({
      sid: z.string(),
      success_redirect_url: z.string().optional(),
      imap_password: z.string().optional(),
      smtp_password: z.string().optional(),
      _meta: z.any().optional(),
    }),
    outputSchema: z.any(),
    annotations: { title: 't', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    restOnlyInputs: ['imap_password', 'smtp_password'],
    ...over,
  };
}

describe('restOnlyInputs', () => {
  it('leaves the REST-only fields out of the shape a client is shown', () => {
    expect(Object.keys(registeredShape(tool())).sort()).toEqual(['_meta', 'sid', 'success_redirect_url']);
  });

  it('keeps every field of a tool that names none', () => {
    expect(Object.keys(registeredShape(tool({ restOnlyInputs: undefined })))).toContain('imap_password');
  });

  it('adds the commit token of a dangerous tool beside what is left', () => {
    const dangerous = tool({ dangerous: true, annotations: { title: 't', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } });
    expect(Object.keys(registeredShape(dangerous)).sort()).toEqual(['_meta', 'commit_token', 'sid', 'success_redirect_url']);
  });

  it('refuses a REST-only field a caller sends anyway, and says why', () => {
    const parsed = callableSchema(tool()).safeParse({ sid: 'x', imap_password: 'secret' });
    expect(parsed.success).toBe(false);
    expect(unknownKeyHint(tool(), [], 'imap_password')).toMatch(/a secret never passes through a model/);
  });

  it('still accepts the call without them', () => {
    expect(callableSchema(tool()).safeParse({ sid: 'x', success_redirect_url: 'https://a.test/' }).success).toBe(true);
  });
});

const op = <T extends z.ZodTypeAny>(value: T) => z.object({ eq: value, in: z.array(value), is_null: z.boolean() }).partial();

const READS = { ...tool().annotations, readOnlyHint: true };

const search = (over: Partial<ToolDefinition> = {}): ToolDefinition =>
  tool({
    name: 'search_things',
    route: { service: 'email', method: 'POST', pathTemplate: '/api/things/search' },
    operation: 'search',
    envelope: 'search',
    annotations: READS,
    restOnlyInputs: undefined,
    inputSchema: z.object({
      filter: z.object({
        status: op(z.enum(['on', 'off'])),
        count: op(z.number()),
        active: z.object({ eq: z.boolean() }).partial(),
        sent_at: z.object({ gte: z.string(), lte: z.string() }).partial(),
        q: z.string(),
      }).partial().optional(),
      include: z.array(z.enum(['owner'])).optional(),
      sort: z.object({ field: z.enum(['created_at']), direction: z.enum(['asc', 'desc']).optional() }).optional(),
      page_size: z.number().int().min(0).max(200).optional(),
      cursor: z.string().nullable().optional(),
      _meta: z.any().optional(),
    }),
    ...over,
  });

const accepted = (definition: ToolDefinition, args?: Record<string, unknown>) => {
  const parsed = parseArguments(definition, args);
  return parsed.ok ? parsed.args : parsed.refusal.content[0].text;
};

/** The refusal's text and the fields it notes for the log. */
const refused = async (definition: ToolDefinition, args?: Record<string, unknown>) => {
  const { result, note } = await withFailureNote(async () => parseArguments(definition, args));
  if (result.ok) throw new Error('the call was accepted');
  return { text: result.refusal.content[0].text ?? '', fields: note?.fields, error: (result.refusal.structuredContent as { error: Record<string, unknown> }).error };
};

// The services behind this server take a few shorthands no advertised schema shows
// (McpFormRequest and FilterOp of the common lib). Refusing one here is refusing a
// call the API answers.
describe('the shorthands of the services', () => {
  it('reads a bare value in a filter field as its eq', () => {
    expect(accepted(search(), { filter: { status: 'on', count: 0, active: false } })).toEqual({
      filter: { status: { eq: 'on' }, count: { eq: 0 }, active: { eq: false } },
    });
  });

  it('refuses an empty one: the service would drop the field and answer every row', async () => {
    const { text, fields } = await refused(search(), { filter: { status: '' } });

    expect(fields).toEqual([{ path: ['filter', 'status'], rule: 'invalid_type(string)' }]);
    expect(text).toContain('filter.status: Expected object, received string; an empty value is no filter, leave the field out');
  });

  it('leaves the text search a text', () => {
    expect(accepted(search(), { filter: { q: 'ann' } })).toEqual({ filter: { q: 'ann' } });
  });

  it('still holds the bare value to what the field takes', async () => {
    expect((await refused(search(), { filter: { status: 'paused' } })).fields).toEqual([{ path: ['filter', 'status', 'eq'], rule: 'invalid_enum_value' }]);
    expect((await refused(search(), { filter: { sent_at: '2026-12-21' } })).fields).toEqual([{ path: ['filter', 'sent_at'], rule: 'invalid_type(string)' }]);
  });

  it('takes limit for page_size, which wins when both come', () => {
    expect(accepted(search(), { limit: 10 })).toEqual({ page_size: 10 });
    expect(accepted(search(), { limit: '10' })).toEqual({ page_size: 10 });
    expect(accepted(search(), { limit: 10, page_size: 20 })).toEqual({ page_size: 20 });
    expect(accepted(search(), { limit: null })).toEqual({});
  });

  it('leaves a parameter called limit to the tool that has one, and refuses it where there is no page', async () => {
    const paged = search({ inputSchema: z.object({ limit: z.number(), page_size: z.number().optional(), _meta: z.any().optional() }) });
    expect(accepted(paged, { limit: 3 })).toEqual({ limit: 3 });
    expect((await refused(tool(), { sid: 'x', limit: 3 })).fields).toEqual([{ path: ['limit'], rule: 'unknown_key' }]);
  });

  it('reads null for a parameter that may be left out as leaving it out', () => {
    expect(accepted(search(), { filter: null, sort: null, page_size: 5 })).toEqual({ page_size: 5 });
    expect(accepted(search(), { cursor: null })).toEqual({ cursor: null });
  });

  it('refuses null for a parameter the tool needs', async () => {
    expect((await refused(tool(), { sid: null })).fields).toEqual([{ path: ['sid'], rule: 'invalid_type(null)' }]);
  });

  // There null can be the value the caller means to write, and leaving the field out
  // would answer "done" to a change that was never made.
  it('keeps refusing null on a tool that edits', async () => {
    const edit = (name: string) => tool({ name, inputSchema: z.object({ sid: z.string(), label: z.string().optional(), _meta: z.any().optional() }), restOnlyInputs: undefined });

    for (const name of ['update_thing', 'set_thing_limits', 'edit_thing', 'change_thing', 'bulk_update_things']) {
      expect((await refused(edit(name), { sid: 'x', label: null })).fields, name).toEqual([{ path: ['label'], rule: 'invalid_type(null)' }]);
    }
    expect(accepted(edit('reset_thing'), { sid: 'x', label: null })).toEqual({ sid: 'x' });
  });

  it('keeps refusing null on a mass action, where the list left out means every row', async () => {
    const mass = tool({ name: 'move_things', massAction: true, inputSchema: z.object({ sids: z.array(z.string()).optional(), _meta: z.any().optional() }), restOnlyInputs: undefined });

    expect((await refused(mass, { sids: null })).fields).toEqual([{ path: ['sids'], rule: 'invalid_type(null)' }]);
  });

  it('never drops a filter field that holds null: the service would answer every row', async () => {
    const { text, fields } = await refused(search(), { filter: { status: null, sent_at: null } });

    expect(fields).toEqual([{ path: ['filter', 'status'], rule: 'invalid_type(null)' }, { path: ['filter', 'sent_at'], rule: 'invalid_type(null)' }]);
    expect(text).toContain('filter.status: Expected object, received null; for an empty one write {"is_null": true}');
    expect(text).toContain('filter.sent_at: Expected object, received null; leave the field out');
  });

  it('takes no key of the caller for a field of ours', async () => {
    const args = JSON.parse('{"__proto__": {"page_size": 5}, "filter": {"constructor": "x", "__proto__": "y"}}') as Record<string, unknown>;

    const { fields } = await refused(search(), args);

    expect(fields?.map(({ rule }) => rule)).toEqual(expect.arrayContaining(['unknown_key']));
    expect(({} as Record<string, unknown>).page_size).toBeUndefined();
  });

  it('takes a call with no arguments at all', async () => {
    expect(accepted(search())).toEqual({});
    expect((await refused(tool())).fields).toEqual([{ path: ['sid'], rule: 'required' }]);
  });
});

// Some clients write every nested value as JSON text; the official Python SDK reads it.
describe('arguments sent as text', () => {
  const note = tool({
    name: 'check_note',
    annotations: READS,
    restOnlyInputs: undefined,
    inputSchema: z.object({
      text: z.string(), body: z.union([z.string(), z.object({ html: z.string() })]).optional(), sids: z.array(z.string()).optional(),
      member_id: z.number().optional(), extra: z.unknown().optional(), _meta: z.any().optional(),
    }),
  });

  it('reads the object, the list, the number and the boolean the text spells', () => {
    expect(accepted(search(), {
      filter: '{"status": {"eq": "on"}, "count": {"in": ["1", 2]}, "active": "true"}', include: '["owner"]', sort: '{"field": "created_at"}', page_size: '5',
    })).toEqual({
      filter: { status: { eq: 'on' }, count: { in: [1, 2] }, active: { eq: true } }, include: ['owner'], sort: { field: 'created_at' }, page_size: 5,
    });
    expect(accepted(search(), { filter: { status: '{"in": ["on", "off"]}', count: '3' } })).toEqual({ filter: { status: { in: ['on', 'off'] }, count: { eq: 3 } } });
  });

  it('never touches text where text fits', () => {
    const written = { text: '{"a": 1}', body: '["b"]', sids: ['12', '[3]'], extra: 'true' };

    expect(accepted(note, written)).toEqual(written);
    expect(accepted(search(), { filter: { q: '["a"]' } })).toEqual({ filter: { q: '["a"]' } });
  });

  it('reads no number that would lose a digit', async () => {
    for (const member_id of ['9007199254740993', '1.50', ' 7', 'seven', '']) {
      expect((await refused(note, { text: 't', member_id })).fields, member_id).toEqual([{ path: ['member_id'], rule: 'invalid_type(string)' }]);
    }
  });

  // A host that asks the person before a write reads the write out of its arguments, and
  // of a text it would see nothing to ask about.
  it('takes a write as it stands', async () => {
    const write = tool({ restOnlyInputs: undefined, inputSchema: z.object({ steps: z.array(z.unknown()).optional(), days: z.number().optional(), filter: z.object({ status: op(z.string()) }).optional(), _meta: z.any().optional() }) });

    expect((await refused(write, { steps: '[{"kind": "send"}]' })).fields).toEqual([{ path: ['steps'], rule: 'invalid_type(string)' }]);
    expect((await refused(write, { days: '7' })).fields).toEqual([{ path: ['days'], rule: 'invalid_type(string)' }]);
    expect((await refused(write, { filter: '{"status": {"eq": "on"}}' })).fields).toEqual([{ path: ['filter'], rule: 'invalid_type(string)' }]);
    expect(accepted(write, { days: null, filter: { status: 'on' } })).toEqual({ filter: { status: { eq: 'on' } } });
  });

  it('holds what it reads to the schema, and names the field inside', async () => {
    expect((await refused(search(), { filter: '{"status": {"eq": "paused"}}' })).fields).toEqual([{ path: ['filter', 'status', 'eq'], rule: 'invalid_enum_value' }]);
    expect((await refused(search(), { filter: 'status is on' })).fields).toEqual([{ path: ['filter'], rule: 'invalid_type(string)' }]);
  });
});

// `_meta` is analytics and goes to no service.
describe('the usage envelope', () => {
  const withEnvelope = search({ inputSchema: search().inputSchema.extend({ _meta: UsageMetaSchema.optional() }) });

  it('never costs the caller the call', () => {
    for (const _meta of [{ user_goal: 'g'.repeat(501) }, { user_goal: 5 }, null, 'a goal']) {
      expect(accepted(withEnvelope, { page_size: 5, _meta }), JSON.stringify(_meta)?.slice(0, 30)).toEqual({ page_size: 5 });
    }
  });

  it('is kept when it fits', () => {
    expect(accepted(withEnvelope, { _meta: { user_goal: 'find the replies', model: 'm' } })).toEqual({ _meta: { user_goal: 'find the replies', model: 'm' } });
    expect(accepted(withEnvelope, { _meta: '{"user_goal": "find the replies"}' })).toEqual({ _meta: { user_goal: 'find the replies' } });
  });
});

describe('the refusal of a call', () => {
  it('carries the arguments the tool takes, in the text and in the envelope', async () => {
    const { text, error } = await refused(search(), { page_size: 500 });

    const shape =
      '{filter?: {status?: {eq|in|is_null: "on"|"off"}, count?: {eq|in|is_null: number}, active?: {eq: boolean}, sent_at?: {gte|lte: string}, q?: string}, '
      + 'include?: "owner"[], sort?: {field: "created_at", direction?: "asc"|"desc"}, page_size?: 0..200, cursor?: string|null}';
    expect(text).toContain(`Call search_things again with arguments of this shape: ${shape}`);
    expect(text).toContain('A filter field is an object keyed by its operator');
    expect(error.suggestion).toContain(shape);
  });

  it('says nothing about filters on a tool that has none', async () => {
    expect((await refused(tool(), {})).text).not.toContain('filter');
  });

  // The shape of a backend's refusal (error-map.ts), so a program that reads one reads both.
  it('opens with the tool, then one line a field with its rule in brackets', async () => {
    const [first, second] = (await refused(tool(), {})).text.split('\n');

    expect(first).toBe('Validation failed for reconnect_thing:');
    expect(second).toBe('  • sid: Required [invalid_type]');
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['a list in a filter field', { filter: { status: ['on', 'off'] } }, 'filter.status: Expected object, received array; for any of several values write {"in": [...]}'],
    ['a filter field one level too high', { status: 'on' }, 'write filter: {"status": {"eq": <value>}}'],
    ['a range field one level too high', { sent_at: '2026-12-21' }, 'write filter: {"sent_at": {"gte": <value>}}'],
    ['a text search one level too high', { q: 'ann' }, 'write filter: {"q": "<text>"}'],
    ['a dotted key', { filter: { 'status.eq': 'on' } }, 'write filter: {"status": {"eq": <value>}}'],
  ])('says what to write for %s', async (_what, args, hint) => {
    expect((await refused(search(), args)).text).toContain(hint);
  });

  it('says so when a tool has no text search', async () => {
    const noText = search({ inputSchema: z.object({ filter: z.object({ status: op(z.string()) }).partial().optional(), _meta: z.any().optional() }) });

    expect((await refused(noText, { filter: { q: 'ann' } })).text).toContain('search_things has no text search; filter by its fields');
    expect((await refused(noText, { q: 'ann' })).text).toContain('search_things has no text search; filter by its fields');
  });
});
