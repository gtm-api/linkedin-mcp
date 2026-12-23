import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerFacadeTools } from './facade';
import { PACING_CONTRACT } from './tool-description';
import { runWithAuthScope } from './auth-scope';
import { withFailureNote } from './failure-note';
import { buildRegistry } from './registry';
import type { ResolvedMount } from './mounts';
import type { AuthScope, DispatchContext, RuntimeDeps, ToolDefinition, ToolPackage, ToolResult } from './types';

// The facade's own parse step: a call arrives inside an opaque `arguments` object,
// and one the tool's contract refuses never reaches dispatch, while one it takes
// arrives parsed. A domain mount reads its calls through the same parseArguments
// (tool-calls.test.ts drives it over the protocol).

function mkTool(over: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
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
      sort: z.object({ field: z.enum(['created_at', 'updated_at']) }).optional(),
      page_size: z.number().int().min(0).max(200).optional(),
      _meta: z.any().optional(),
    }),
    outputSchema: z.any(),
    annotations: { title: 'Search things', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    ...over,
  };
}

const deps = { config: { envName: 'test' } } as unknown as RuntimeDeps;
const SCOPE = {
  token: 't', teamSid: null, actor: { type: 'user', sid: 'us_1' },
  permissions: [], traceId: 'trace', mountPath: '/mcp',
} as AuthScope;

/** Registers the facade against a stub server and returns its handlers. */
function facade(tools: ToolDefinition[]) {
  const dispatched: DispatchContext[] = [];
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<ToolResult>>();
  const server = {
    registerTool: (name: string, _config: unknown, handler: (args: Record<string, unknown>) => Promise<ToolResult>) => {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;

  const pkg: ToolPackage = { id: 'mcp.linkedin/things', service: 'linkedin', entity: 'things', tools };
  const mount: ResolvedMount = {
    config: { path: '/mcp/linkedin/things', name: 'Things', instructions: 'Things.' },
    tools,
  } as unknown as ResolvedMount;

  registerFacadeTools(server, [mount], buildRegistry([pkg]), deps, async (ctx) => {
    dispatched.push(ctx);
    return { content: [{ type: 'text', text: 'ok' }] };
  });

  // The worker populates the AsyncLocalStorage scope before any handler runs;
  // the facade reads it only AFTER the parse, which the rejection tests rely on.
  const call = (args: Record<string, unknown>) => runWithAuthScope(SCOPE, () => handlers.get('call_tool')!(args));
  const list = handlers.get('get_toolset_tools')!;
  return { call, list, dispatched };
}

describe('facade call_tool argument validation', () => {
  it('rejects an off-contract value before dispatch, with a validation_failed envelope', async () => {
    const { call, dispatched } = facade([mkTool()]);

    const result = await call({ name: 'search_things', arguments: { sort: { field: 'nope' } } });

    // Nothing reached the middleware chain: no preview round trip, no backend hop.
    expect(dispatched).toEqual([]);
    expect(result.isError).toBe(true);
    const envelope = result.structuredContent as { success: boolean; error: Record<string, unknown> };
    expect(envelope.success).toBe(false);
    expect(envelope.error.code).toBe('validation_failed');
    expect(envelope.error.context).toMatchObject({ source: 'mcp_runtime', tool: 'search_things' });
    // The offending key is named, so the agent can fix the call from the message.
    expect(Object.keys(envelope.error.field_errors as object)).toEqual(['sort.field']);
    expect(result.content[0].text).toContain('sort.field');
  });

  it('rejects a bound the inputSchema states and the backend enforces', async () => {
    const { call, dispatched } = facade([mkTool()]);

    const result = await call({ name: 'search_things', arguments: { page_size: 500 } });

    expect(dispatched).toEqual([]);
    expect(Object.keys((result.structuredContent as { error: { field_errors: object } }).error.field_errors)).toEqual(['page_size']);
  });

  // Until 2026-09-16 an undeclared key was stripped in silence and the call
  // went through (the MCP audit report, items 1 and 2: a dotted filter key
  // parsed to an empty filter and answered the whole team). Now it is the 422
  // the backend would answer, with a hint that names the shape.
  it('refuses a key the schema does not declare, with a hint, and dispatches nothing', async () => {
    const { call, dispatched } = facade([mkTool()]);

    const result = await call({ name: 'search_things', arguments: { page_size: 25, bogus: 'x' } });

    expect(result.isError).toBe(true);
    expect(dispatched).toEqual([]);
    const errors = (result.structuredContent as { error: { code: string; field_errors: Record<string, Array<{ rule: string; message: string }>> } }).error;
    expect(errors.code).toBe('validation_failed');
    expect(errors.field_errors['(root)'][0].rule).toBe('unknown_key');
    expect(errors.field_errors['(root)'][0].message).toContain('unknown key "bogus"');
  });

  it('names the nested shape for a dotted filter key and filter.q for a top-level q', async () => {
    const { call, dispatched } = facade([mkTool({
      inputSchema: z.object({
        filter: z.object({ name: z.object({ eq: z.string().optional() }).optional(), q: z.string().optional() }).optional(),
        page_size: z.number().int().min(0).max(200).optional(),
        _meta: z.any().optional(),
      }),
    })]);

    const dotted = await call({ name: 'search_things', arguments: { filter: { 'name.eq': 'Ann' } } });
    expect(dotted.isError).toBe(true);
    const dottedErrors = (dotted.structuredContent as { error: { field_errors: Record<string, Array<{ message: string }>> } }).error.field_errors;
    expect(dottedErrors['filter'][0].message).toContain('filter: {"name": {"eq": <value>}}');

    const topQ = await call({ name: 'search_things', arguments: { q: 'Ann' } });
    expect(topQ.isError).toBe(true);
    const qErrors = (topQ.structuredContent as { error: { field_errors: Record<string, Array<{ message: string }>> } }).error.field_errors;
    expect(qErrors['(root)'][0].message).toContain('filter: {"q": "<text>"}');

    expect(dispatched).toEqual([]);
  });

  it('accepts commit_token on a dangerous tool, which the tool schema itself never declares', async () => {
    const { call, dispatched } = facade([mkTool({
      name: 'delete_thing',
      operation: 'delete',
      envelope: 'delete_simple',
      dangerous: true,
      annotations: { title: 'Delete thing', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    })]);

    const result = await call({ name: 'delete_thing', arguments: { commit_token: 'tok_1' } });

    expect(result.isError).toBeUndefined();
    expect(dispatched[0].args).toEqual({ commit_token: 'tok_1' });
  });

  it('sets teamSidOverride from the top-level team_sid param, never through args', async () => {
    const { call, dispatched } = facade([mkTool()]);

    const result = await call({ name: 'search_things', arguments: { page_size: 5 }, team_sid: 'ts_tm_bbbbbbbbbbbb' });

    expect(result.isError).toBeUndefined();
    expect(dispatched[0].teamSidOverride).toBe('ts_tm_bbbbbbbbbbbb');
    expect(dispatched[0].args).toEqual({ page_size: 5 });
  });

  it('lifts arguments.team_sid on a tool that does not own the field (the natural agent gesture)', async () => {
    const { call, dispatched } = facade([mkTool()]);

    const result = await call({ name: 'search_things', arguments: { page_size: 5, team_sid: 'ts_tm_bbbbbbbbbbbb' } });

    expect(result.isError).toBeUndefined();
    expect(dispatched[0].teamSidOverride).toBe('ts_tm_bbbbbbbbbbbb');
    expect(dispatched[0].args).toEqual({ page_size: 5 });
  });

  it('rejects a malformed lifted team_sid instead of silently dropping it', async () => {
    const { call, dispatched } = facade([mkTool()]);

    const result = await call({ name: 'search_things', arguments: { team_sid: 'not-a-team' } });

    expect(dispatched).toEqual([]);
    expect(result.isError).toBe(true);
    expect(Object.keys((result.structuredContent as { error: { field_errors: object } }).error.field_errors)).toEqual(['team_sid']);
  });

  it('leaves team_sid in the args of a tool whose own contract claims the field', async () => {
    const { call, dispatched } = facade([mkTool({
      name: 'create_api_key',
      operation: 'create',
      envelope: 'create',
      inputSchema: z.object({ team_sid: z.string(), label: z.string().optional(), _meta: z.any().optional() }),
      annotations: { title: 'Create api key', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    })]);

    const result = await call({ name: 'create_api_key', arguments: { team_sid: 'ts_tm_bbbbbbbbbbbb', label: 'ci' } });

    expect(result.isError).toBeUndefined();
    expect(dispatched[0].teamSidOverride).toBeUndefined();
    expect(dispatched[0].args).toEqual({ team_sid: 'ts_tm_bbbbbbbbbbbb', label: 'ci' });
  });

  it('reads arguments sent as JSON text', async () => {
    const { call, dispatched } = facade([mkTool()]);

    await call({ name: 'search_things', arguments: '{"page_size": 5, "sort": {"field": "created_at"}}' });

    expect(dispatched[0].args).toEqual({ page_size: 5, sort: { field: 'created_at' } });
  });

  // Dropped in silence, a filter written there answered every row of the team.
  it('takes a parameter of the tool written beside its name, and what stands in arguments wins', async () => {
    const { call, dispatched } = facade([mkTool()]);

    await call({ name: 'search_things', page_size: 5, sort: { field: 'created_at' } });
    await call({ name: 'search_things', page_size: 5, arguments: { page_size: 7 } });

    expect(dispatched.map(({ args }) => args)).toEqual([{ page_size: 5, sort: { field: 'created_at' } }, { page_size: 7 }]);
  });

  // A host that asks the person before a write reads the write out of `arguments`: a
  // commit_token it cannot see there passes for a preview call, which asks nobody.
  it('runs no write that stands outside "arguments", and shows where it goes', async () => {
    const { call, dispatched } = facade([mkTool({
      name: 'delete_thing',
      operation: 'delete',
      envelope: 'delete_simple',
      dangerous: true,
      inputSchema: z.object({ sid: z.string(), _meta: z.any().optional() }),
      annotations: { title: 'Delete thing', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    })]);
    const refused = (args: Record<string, unknown>) => withFailureNote(() => call({ name: 'delete_thing', ...args }));

    const beside = await refused({ sid: 'th_1', commit_token: 't' });
    const text = await refused({ arguments: '{"sid": "th_1", "commit_token": "t"}' });
    const split = await refused({ arguments: { sid: 'th_1' }, commit_token: 't' });

    expect(dispatched).toEqual([]);
    expect([beside, text, split].map(({ note }) => note)).toEqual([
      { reason: 'invalid_arguments', fields: [{ path: ['sid'], rule: 'outside_arguments' }, { path: ['commit_token'], rule: 'outside_arguments' }] },
      { reason: 'invalid_arguments', fields: [{ path: ['arguments'], rule: 'invalid_type(string)' }] },
      { reason: 'invalid_arguments', fields: [{ path: ['commit_token'], rule: 'outside_arguments' }] },
    ]);
    expect(beside.result.content[0].text).toContain('sid: it stands beside "name"; a tool that changes something takes it inside "arguments" alone [outside_arguments]');
    expect(text.result.content[0].text).toContain('arguments: Expected object, received string');
    expect(text.result.content[0].text).toContain('Call delete_thing again with arguments of this shape: {sid: string, commit_token?: string}');

    // What stands in both places runs as it stands in `arguments`.
    await call({ name: 'delete_thing', sid: 'th_2', arguments: { sid: 'th_1', commit_token: 't' }, reason: 'the person asked' });
    expect(dispatched.map(({ args }) => args)).toEqual([{ sid: 'th_1', commit_token: 't' }]);
  });

  it('refuses a filter field written there, and says where it belongs', async () => {
    const { call, dispatched } = facade([mkTool({ inputSchema: z.object({ filter: z.object({ status: z.object({ eq: z.string() }) }).partial().optional(), _meta: z.any().optional() }) })]);

    const result = await call({ name: 'search_things', status: 'on' });

    expect(dispatched).toEqual([]);
    expect(result.content[0].text).toContain('write filter: {"status": {"eq": <value>}}');
  });

  it('ignores a key there that is none of the tool', async () => {
    const { call, dispatched } = facade([mkTool()]);

    await call({ name: 'search_things', arguments: { page_size: 5 }, explanation: 'the newest things first' });

    expect(dispatched[0].args).toEqual({ page_size: 5 });
  });

  it('reads null as nothing said, in its own parameters too', async () => {
    const { call, list, dispatched } = facade([mkTool()]);

    await call({ name: 'search_things', arguments: null, team_sid: null });

    expect(dispatched[0]).toMatchObject({ args: {} });
    expect(dispatched[0].teamSidOverride).toBeUndefined();
    expect((await list({ toolset: 'linkedin.things', verbose: null })).isError).toBeUndefined();
  });

  it('runs a call whose usage envelope is too long', async () => {
    const { call, dispatched } = facade([mkTool()]);

    await call({ name: 'search_things', arguments: { page_size: 5 }, _meta: { user_goal: 'g'.repeat(501) } });

    expect(dispatched[0].args).toEqual({ page_size: 5 });
  });

  it('still reports an unknown tool name rather than parsing against nothing', async () => {
    const { call, dispatched } = facade([mkTool()]);

    const result = await call({ name: 'no_such_tool', arguments: {} });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Unknown tool');
    expect(dispatched).toEqual([]);
  });

  // An agent that runs everything through call_tool runs these through it too, and
  // was told there is no such tool.
  it('runs the two discovery tools when they are named', async () => {
    const { call, dispatched } = facade([mkTool()]);

    const toolsets = await call({ name: 'list_toolsets', arguments: {} });
    expect(toolsets.structuredContent).toMatchObject({ toolsets: [{ toolset: 'linkedin.things', tool_count: 1 }] });
    const listing = await call({ name: 'get_toolset_tools', arguments: { toolset: 'linkedin.things' } });
    expect(listing.structuredContent).toMatchObject({ toolset: 'linkedin.things', tools: [{ name: 'search_things' }] });
    expect(dispatched).toEqual([]);
  });

  it('does not run itself', async () => {
    const { call } = facade([mkTool()]);

    const result = await call({ name: 'call_tool', arguments: { name: 'list_toolsets' } });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Unknown tool "call_tool"');
  });

  it('names the served tools nearest to one that does not exist', async () => {
    const restOnly = mkTool({ name: 'get_things_metrics', surface: 'api', route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/things/metrics' } });
    const { call } = facade([mkTool(), restOnly]);

    const text = (await call({ name: 'get_thing' })).content[0].text;

    expect(text).toContain('Unknown tool "get_thing". The closest names here: search_things.');
    expect(text).toContain('list_toolsets and get_toolset_tools find a tool by its domain');
  });

  it('answers a call without a name with what it takes', async () => {
    const { call } = facade([mkTool()]);

    const result = await call({ tool: 'search_things' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Validation failed for call_tool:');
    expect(result.content[0].text).toContain('name: Required');
  });

  it('verbose get_toolset_tools lists commit_token among a dangerous tool params', async () => {
    const { list } = facade([mkTool({
      name: 'delete_thing',
      operation: 'delete',
      envelope: 'delete_simple',
      dangerous: true,
      annotations: { title: 'Delete thing', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    })]);

    const result = await list({ toolset: 'linkedin.things', verbose: true });
    const [tool] = (result.structuredContent as { tools: Array<{ params: string[] }> }).tools;

    expect(tool.params).toContain('commit_token');
  });
});

// tools/list on /mcp describes the three meta-tools, so the listing is the only place
// an agent reads what a tool takes. Until 2026-12-22 it gave the names alone.
describe('facade get_toolset_tools and the arguments', () => {
  const filtered = mkTool({
    inputSchema: z.object({
      filter: z.object({ status: z.object({ eq: z.enum(['on', 'off']) }).partial().optional() }).optional(),
      page_size: z.number().int().min(0).max(200).optional(),
      _meta: z.any().optional(),
    }),
  });

  it('shows on a verbose row what each parameter holds', async () => {
    const { list } = facade([filtered]);

    const listing = (await list({ toolset: 'linkedin.things', verbose: true })).structuredContent as {
      filters?: string; arguments?: string; tools: Array<{ params: string[]; arguments: string }>;
    };

    expect(listing.tools[0].arguments).toBe('{filter?: {status?: {eq: "on"|"off"}}, page_size?: 0..200}');
    expect(listing.tools[0].params).toEqual(['filter', 'page_size', '_meta']);
    expect(listing.filters).toContain('keyed by its operator');
    expect(listing).not.toHaveProperty('arguments');
  });

  it('says in the lite listing that it leaves them out, and how a filter is written', async () => {
    const { list } = facade([filtered]);

    const listing = (await list({ toolset: 'linkedin.things' })).structuredContent as Record<string, unknown> & { tools: object[] };

    expect(listing.arguments).toContain('verbose:true');
    expect(listing.filters).toContain('keyed by its operator');
    expect(listing.tools[0]).not.toHaveProperty('arguments');
  });

  it('says nothing about filters in a toolset that has none', async () => {
    const { list } = facade([mkTool()]);

    expect((await list({ toolset: 'linkedin.things' })).structuredContent).not.toHaveProperty('filters');
  });
});

describe('facade get_toolset_tools and the toolset id', () => {
  it.each(['linkedin.things', 'linkedin/things', '/mcp/linkedin/things', 'mcp.linkedin.things', ' linkedin.things '])('takes %s', async (toolset) => {
    const { list } = facade([mkTool()]);

    expect((await list({ toolset })).structuredContent).toMatchObject({ toolset: 'linkedin.things' });
  });

  it.each<[string, Record<string, unknown>]>([
    ['an id that does not exist', { toolset: 'linkedin' }],
    ['none', {}],
  ])('answers %s with the ids there are', async (_what, args) => {
    const { list } = facade([mkTool()]);

    const result = await list(args);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('The toolset ids: linkedin.things.');
  });
});

// The facade registers three meta-tools, so neither the per-tool MCP annotations
// nor a mount's server instructions reach its client: the listing is the only
// place a facade agent can learn that a call drives a live session and is paced.
describe('facade get_toolset_tools pacing', () => {
  const send = mkTool({
    name: 'send_thing',
    description: 'Send a thing.',
    operation: 'action',
    envelope: 'action',
    pacedBucket: 'send_messages',
    annotations: { title: 'Send thing', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  });

  it('marks the paced tool in the lite row and states the contract once for the listing', async () => {
    const { list } = facade([mkTool(), send]);

    const listing = (await list({ toolset: 'linkedin.things' })).structuredContent as {
      pacing?: string; tools: Array<{ name: string; summary: string }>;
    };

    expect(listing.pacing).toBe(PACING_CONTRACT);
    expect(listing.tools.find((row) => row.name === 'send_thing')!.summary).toBe('Send a thing. Paced: send_messages.');
    expect(listing.tools.find((row) => row.name === 'search_things')!.summary).toBe('Search things.');
  });

  it('carries the bucket and the session-driving hints on a verbose row', async () => {
    const { list } = facade([mkTool(), send]);

    const { tools } = (await list({ toolset: 'linkedin.things', verbose: true })).structuredContent as {
      tools: Array<{ name: string; read_only: boolean; open_world: boolean; paced_bucket: string | null }>;
    };

    expect(tools.find((row) => row.name === 'send_thing')).toMatchObject({ read_only: false, open_world: true, paced_bucket: 'send_messages' });
    expect(tools.find((row) => row.name === 'search_things')).toMatchObject({ read_only: true, open_world: false, paced_bucket: null });
  });

  it('adds no pacing note to a toolset that has no paced tool', async () => {
    const { list } = facade([mkTool()]);

    const listing = (await list({ toolset: 'linkedin.things' })).structuredContent as Record<string, unknown>;

    expect(listing).not.toHaveProperty('pacing');
  });
});

// A REST-only definition (surface api, 2026-11-06) sits in the registry for the
// generator and the gates and on no mount; call_tool resolves names against the
// registry, so it has to refuse the name itself or /mcp would be the one door
// that still runs the tool.
describe('facade call_tool and the REST-only surface', () => {
  it('refuses a tool whose surface is api without dispatching, and runs its served sibling', async () => {
    const restOnly = mkTool({
      name: 'create_thing',
      operation: 'create',
      envelope: 'create',
      route: { service: 'linkedin', method: 'POST', pathTemplate: '/api/things' },
      surface: 'api',
      inputSchema: z.object({ label: z.string(), _meta: z.any().optional() }),
      annotations: { title: 'Create thing', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    });
    const { call, dispatched } = facade([mkTool(), restOnly]);

    const refused = await call({ name: 'create_thing', arguments: { label: 'x' } });

    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('REST only');
    expect(dispatched).toEqual([]);

    const served = await call({ name: 'search_things', arguments: { page_size: 5 } });
    expect(served.isError).toBeUndefined();
    expect(dispatched.map((ctx) => ctx.tool.name)).toEqual(['search_things']);
  });
});
