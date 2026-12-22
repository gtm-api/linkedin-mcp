import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { EmptyResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { runWithAuthScope } from './auth-scope';
import { withFailureNote } from './failure-note';
import { buildRegistry } from './registry';
import type { ResolvedMount } from './mounts';
import { createServerFactory } from './server-factory';
import { closestNames } from './tool-calls';
import type { AuthScope, RuntimeDeps, ToolDefinition, ToolResult } from './types';

// A server as a client meets it, over the protocol: what tools/call answers on a
// domain mount, and what a method the server does not serve gets.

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
  inputSchema: z.object({ page_size: z.number().int().min(0).max(200).optional(), _meta: z.any().optional() }),
  outputSchema: z.any(),
  annotations: { title: 'Search things', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};
const mount = { config: { path: '/mcp/linkedin/things', name: 'things' }, tools: [search] } as unknown as ResolvedMount;
const registry = buildRegistry([{ id: 'mcp.linkedin/things', service: 'linkedin', entity: 'things', tools: [search] }]);

const error = vi.fn();
const deps = { config: { version: '1' }, logger: { info: vi.fn(), warn: vi.fn(), error } } as unknown as RuntimeDeps;

const SCOPE = {
  token: 't', teamSid: null, actor: { type: 'user', sid: 'us_1' },
  permissions: [], traceId: 'trace-1', mountPath: '/mcp/linkedin/things',
} as AuthScope;

let run: () => Promise<ToolResult>;
let client: Client;

beforeEach(async () => {
  error.mockClear();
  run = async () => ({ content: [{ type: 'text', text: 'ran' }] });
  const server = createServerFactory(registry, deps, [() => run()])(mount);
  const [near, far] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test', version: '1' });
  await Promise.all([server.connect(far), client.connect(near)]);
});
afterEach(() => client.close());

const call = async (params: { name: string; arguments?: Record<string, unknown> }) =>
  (await runWithAuthScope(SCOPE, () => client.callTool(params))) as unknown as ToolResult;

describe('tools/call on a domain mount', () => {
  it('lists the tools it answers', async () => {
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(['search_things']);
  });

  it('refuses arguments with the envelope the unified endpoint answers', async () => {
    const result = await call({ name: 'search_things', arguments: { page_size: 500, bogus: 1 } });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      success: false,
      error: { code: 'validation_failed', context: { source: 'mcp_runtime', tool: 'search_things' }, field_errors: { page_size: [{ rule: 'too_big' }], '(root)': [{ rule: 'unknown_key' }] } },
    });
  });

  it('refuses a name it does not serve, says which it does, and notes why', async () => {
    const { result, note } = await withFailureNote(() => call({ name: 'searchThing' }));

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Unknown tool "searchThing". The closest names here: search_things. tools/list names the tools of this server.');
    expect(note).toEqual({ reason: 'unknown_tool' });
  });

  it('runs a call that has nothing to say in its arguments', async () => {
    expect((await call({ name: 'search_things' })).content[0].text).toBe('ran');
  });

  it('answers a throw of our own code in neutral words, and logs the real ones', async () => {
    run = async () => {
      throw new Error('connect ECONNREFUSED 10.0.0.7:443');
    };

    const { result, note } = await withFailureNote(() => call({ name: 'search_things' }));

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      'search_things failed inside the MCP server, so whether it ran is not known. If it keeps failing, report it with the trace id trace-1.',
    );
    expect(note).toEqual({ reason: 'internal_error' });
    expect(error).toHaveBeenCalledWith({ trace_id: 'trace-1', event: 'tool_call_threw', tool: 'search_things', error: 'connect ECONNREFUSED 10.0.0.7:443' });
  });
});

describe('a method this server has no handler for', () => {
  const ask = (method: string) => client.request({ method } as never, EmptyResultSchema.passthrough());

  it.each([
    ['resources/list', { resources: [] }],
    ['resources/templates/list', { resourceTemplates: [] }],
    ['prompts/list', { prompts: [] }],
  ])('%s is an empty list', async (method, empty) => {
    expect(await ask(method)).toEqual(empty);
  });

  // The code, not the words, is what a client of the 2026-07-28 revision reads to
  // fall back to `initialize`.
  it.each(['server/discover', 'resources/read', 'constructor'])('%s is not found', async (method) => {
    await expect(ask(method)).rejects.toMatchObject({ code: -32601 });
  });
});

describe('closestNames', () => {
  const served = [
    'get_linkedin_account', 'get_linkedin_account_my_analytics', 'search_linkedin_account_smart_limits', 'search_linkedin_connections',
    'search_linkedin_connection_requests', 'send_linkedin_connection_request', 'sync_my_linkedin_connections', 'list_toolsets',
  ];

  it.each([
    ['get_linkedin_connection_request', 'search_linkedin_connection_requests'],
    ['get_linkedin_account_limits', 'search_linkedin_account_smart_limits'],
    ['search_my_linkedin_connections', 'search_linkedin_connections'],
    ['listToolsets', 'list_toolsets'],
  ])('offers for %s the tool that was meant', (asked, meant) => {
    expect(closestNames(asked, served)).toContain(meant);
  });

  it('offers three names at most, and none for a word of no tool', () => {
    expect(closestNames('linkedin_connection', served).length).toBeLessThanOrEqual(3);
    expect(closestNames('weather', served)).toEqual([]);
    expect(closestNames('', served)).toEqual([]);
  });
});
