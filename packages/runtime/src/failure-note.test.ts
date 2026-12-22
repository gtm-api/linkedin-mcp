import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { failureLine, noteBackendFailure, noteFailure, outcomeOf, withFailureNote } from './failure-note';
import { buildRegistry } from './registry';
import type { ToolDefinition } from './types';

// What the wide event of a message says about a call that was not answered. The
// calls themselves, one per reason, are in apps/worker/src/index.test.ts.

const search: ToolDefinition = {
  name: 'search_things',
  description: 'Search things.',
  service: 'linkedin',
  entity: 'things',
  mount: 'linkedin.things',
  route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/things/search' },
  operation: 'search',
  envelope: 'search',
  availability: 'ga',
  dangerous: false,
  inputSchema: z.object({
    filter: z.object({ status: z.object({ eq: z.string() }) }).optional(),
    to: z.array(z.object({ email: z.string() })).optional(),
    _meta: z.any().optional(),
  }),
  outputSchema: z.any(),
  annotations: { title: 'Search things', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};
const registry = buildRegistry([{ id: 'mcp.linkedin/things', service: 'linkedin', entity: 'things', tools: [search] }]);

describe('the note of a message', () => {
  it('is its own, whatever runs beside it', async () => {
    const run = (code: string, ms: number) =>
      withFailureNote(async () => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        noteFailure({ reason: 'team_refused', code });
        await new Promise((resolve) => setTimeout(resolve, ms));
        return code;
      });

    const [slow, fast] = await Promise.all([run('slow', 10), run('fast', 1)]);

    expect(slow).toEqual({ result: 'slow', note: { reason: 'team_refused', code: 'slow' } });
    expect(fast).toEqual({ result: 'fast', note: { reason: 'team_refused', code: 'fast' } });
  });

  it('is the last one noted, and null when nothing was refused', async () => {
    const twice = await withFailureNote(async () => {
      noteFailure({ reason: 'backend_5xx' });
      noteFailure({ reason: 'answer_too_large' });
    });

    expect(twice.note).toEqual({ reason: 'answer_too_large' });
    expect((await withFailureNote(async () => 1)).note).toBeNull();
  });

  it('names the service\'s own code and fields, and the status where there is no code', async () => {
    const noted = async (status: number, envelope: unknown) => (await withFailureNote(async () => noteBackendFailure(status, envelope))).note;

    expect(await noted(422, { error: { code: 'validation_failed', field_errors: { 'to.0.email': [{ rule: 'email', message: 'x' }] } } })).toEqual({
      reason: 'backend_4xx',
      code: 'validation_failed',
      fields: [{ path: ['to', 0, 'email'], rule: 'email' }],
    });
    expect(await noted(502, null)).toEqual({ reason: 'backend_5xx', code: 'http_502', fields: [] });
    expect(await noted(404, { message: 'gone' })).toMatchObject({ reason: 'backend_4xx', code: 'http_404' });
  });
});

describe('outcomeOf', () => {
  it('answers ok to a result, and to a notification that has none', () => {
    expect(outcomeOf({ result: { content: [] } }, null)).toEqual({ ok: true, failure: null });
    expect(outcomeOf(null, null)).toEqual({ ok: true, failure: null });
  });

  it('drops a note of a call that was answered in the end', () => {
    expect(outcomeOf({ result: { content: [] } }, { reason: 'backend_5xx' })).toEqual({ ok: true, failure: null });
  });

  it('counts a method we do not serve as answered, and keeps its reason', () => {
    expect(outcomeOf({ error: { code: -32601, message: 'Method not found' } }, null)).toEqual({ ok: true, failure: { reason: 'method_not_found' } });
  });

  it.each([
    [-32602, 'invalid_params'],
    [-32600, 'invalid_request'],
    [-32603, 'internal_error'],
    [-32000, 'internal_error'],
  ])('reads the JSON-RPC error %i as %s', (code, reason) => {
    expect(outcomeOf({ error: { code } }, null)).toEqual({ ok: false, failure: { reason } });
  });

  it('says unexplained when a refusal noted nothing', () => {
    expect(outcomeOf({ result: { isError: true } }, null)).toEqual({ ok: false, failure: { reason: 'unexplained' } });
  });
});

describe('failureLine', () => {
  it('writes the fields of a refused call as one string', () => {
    const line = failureLine(
      { reason: 'invalid_arguments', fields: [{ path: ['filter', 'status'], rule: 'invalid_type(string)' }, { path: ['to', 3, 'email'], rule: 'required' }, { path: [], rule: 'custom' }] },
      registry,
    );

    expect(line).toEqual({ reason: 'invalid_arguments', fields: 'filter.status:invalid_type(string) to[].email:required (root):custom' });
  });

  // A key is the caller's text as much as a value is: an agent that turns a
  // contact's address into a key must not put it in our log.
  it('writes no word of the caller\'s: an unknown key, code or rule', () => {
    const line = failureLine(
      {
        reason: 'backend_4xx',
        code: 'No such person: ann@example.com',
        fields: [
          { path: ['ann@example.com'], rule: 'unknown_key' },
          { path: ['filter', 'Ann Smith'], rule: 'must not be Ann' },
          { path: ['constructor'], rule: 'unknown_key' },
        ],
      },
      registry,
    );

    expect(line).toEqual({ reason: 'backend_4xx', fields: '?:unknown_key filter.?:invalid' });
  });

  it('names a usual wrong guess at a parameter', () => {
    expect(failureLine({ reason: 'invalid_arguments', fields: [{ path: ['per_page'], rule: 'unknown_key' }] }, registry).fields).toBe('per_page:unknown_key');
  });

  it('writes five fields and counts the rest', () => {
    const fields = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((rule) => ({ path: ['filter'], rule }));

    expect(failureLine({ reason: 'invalid_arguments', fields }, registry).fields).toBe('filter:a filter:b filter:c filter:d filter:e +2');
  });

  it('adds nothing to an answered message', () => {
    expect(failureLine(null, registry)).toEqual({});
  });
});

// A gate added without a note would go out as `unexplained`, which nobody reads until
// it is the largest row of the count. error-map.ts words refusals for the files that
// decide on them, so the note is theirs and it is held to none.
describe('every file that refuses a call', () => {
  const root = fileURLToPath(new URL('.', import.meta.url));
  const refusing = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && file !== 'error-map.ts')
    .map((file) => ({ file, source: readFileSync(`${root}${file}`, 'utf8') }))
    .filter(({ source }) => /isError: true|\b(mapErrorEnvelope|httpErrorResult|transportErrorResult)\(/.test(source));

  it('is found', () => {
    expect(refusing.map(({ file }) => file)).toEqual(expect.arrayContaining(['dispatcher.ts', 'input-schema.ts', 'middleware/preview-gate.ts', 'tool-calls.ts']));
  });

  it.each(refusing)('$file notes why', ({ source }) => {
    expect(source).toMatch(/\b(noteFailure|noteBackendFailure|refusal)\(/);
  });
});
