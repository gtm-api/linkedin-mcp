import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ResolvedMount } from './mounts';
import type { Registry } from './registry';
import type { DispatchContext, RuntimeDeps, ToolResult } from './types';
import type { ToolMiddleware } from './chain';
import { composeChain } from './chain';
import { dispatch } from './dispatcher';
import { getAuthScope } from './auth-scope';
import { registerFacadeTools } from './facade';
import { callableSchema, parseArguments } from './input-schema';
import { answerOtherMethods, answerToolCalls, type ToolCall, type ToolCalls } from './tool-calls';
import { PACING_CONTRACT, toolDescription } from './tool-description';

export type ServerFactory = (mount: ResolvedMount, catalog?: ResolvedMount[]) => McpServer;

// Appended to every mount's server instructions (facade included), here at the
// single SDK seam so no mount can opt out: whatever the surface, the client
// agent answers its user with the minimum, not with prose around the data.
export const REPLY_STYLE =
  'Reply style: keep every answer as simple and short as the request allows, for support answers and plain context alike. Give the minimum that answers the ask or supplies the needed context, then stop. No filler, no padding, no unrequested detail.';

/**
 * Mount instructions + the pacing contract when the surface has paced tools + the
 * global reply-style rule; the rule alone when a mount has neither.
 */
export function composeInstructions(mountInstructions?: string, paced = false): string {
  return [mountInstructions, paced ? PACING_CONTRACT : undefined, REPLY_STYLE].filter(Boolean).join('\n\n');
}

// Build a factory that returns a fresh McpServer per request (stateless,
// server-instance-per-request). The generic dispatch is wrapped once with the
// middleware chain; each tool handler reads its AuthScope from AsyncLocalStorage
// (populated by the worker before the request runs). A `facade: 'toolsets'`
// mount registers the 3 meta-tools over the whole registry instead of a flat
// tool list; `catalog` is the set of domain mounts it presents as toolsets.
// What a server answers to tools/call, and to a method it has no handler for, is
// tool-calls.ts, on both kinds of mount.
export function createServerFactory(
  registry: Registry,
  deps: RuntimeDeps,
  middlewares: ToolMiddleware[] = [],
): ServerFactory {
  const run = composeChain(middlewares, dispatch);

  return (mount: ResolvedMount, catalog: ResolvedMount[] = []): McpServer => {
    const server = new McpServer(
      { name: mount.config.name, version: deps.config.version },
      {
        instructions: composeInstructions(
          mount.config.instructions,
          (mount.config.facade === 'toolsets' ? catalog.flatMap((m) => m.tools) : mount.tools).some((tool) => tool.pacedBucket),
        ),
      },
    );

    const calls = mount.config.facade === 'toolsets'
      ? registerFacadeTools(server, catalog, registry, deps, run)
      : registerMountTools(server, mount, deps, run);
    answerToolCalls(server, calls, deps.logger);
    answerOtherMethods(server);
    return server;
  };
}

/** A domain mount's tools, each under its own name. */
function registerMountTools(
  server: McpServer,
  mount: ResolvedMount,
  deps: RuntimeDeps,
  run: (ctx: DispatchContext) => Promise<ToolResult>,
): ToolCalls {
  const calls: ToolCalls = new Map();
  for (const tool of mount.tools) {
    const call: ToolCall = async (raw) => {
      const parsed = parseArguments(tool, raw);
      return parsed.ok ? run({ tool, args: parsed.args, scope: getAuthScope(), deps }) : parsed.refusal;
    };
    // The callable schema (incl. commit_token on dangerous tools) comes from
    // input-schema.ts, the same module both entry points parse a call with, so
    // neither can advertise a contract the other does not keep.
    server.registerTool(
      tool.name,
      { description: toolDescription(tool), inputSchema: callableSchema(tool), annotations: tool.annotations },
      call,
    );
    calls.set(tool.name, call);
  }
  return calls;
}
