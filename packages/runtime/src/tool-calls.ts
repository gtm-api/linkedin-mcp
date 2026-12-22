import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { tryGetAuthScope } from './auth-scope';
import { type FailureNote, noteFailure } from './failure-note';
import type { Logger, ToolResult } from './types';

/** One name a server answers: reads the arguments as they came, refuses them or runs the tool. */
export type ToolCall = (raw?: Record<string, unknown>) => Promise<ToolResult>;
export type ToolCalls = Map<string, ToolCall>;

/** A refusal in plain words, noted for the wide event. */
export function refusal(text: string, note: FailureNote): ToolResult {
  noteFailure(note);
  return { content: [{ type: 'text', text }], isError: true };
}

/** The words of a tool name, `connection_requests` and `ConnectionRequest` alike. */
const wordsOf = (name: string): Set<string> =>
  new Set(name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((word) => word.replace(/s$/, '')));

/**
 * Up to three served names that share the most with the one asked for. A word counts
 * by how rare it is among the served names: what tells get_linkedin_account_limits
 * apart is `limits`, not the three words every other tool has too.
 */
export function closestNames(name: string, served: Iterable<string>): string[] {
  const candidates = [...served].map((candidate) => ({ candidate, words: wordsOf(candidate) }));
  const uses = new Map<string, number>();
  for (const { words } of candidates) for (const word of words) uses.set(word, (uses.get(word) ?? 0) + 1);
  const weightOf = (words: Iterable<string>) =>
    [...words].reduce((sum, word) => sum + 1 + Math.log((candidates.length + 1) / ((uses.get(word) ?? 0) + 1)), 0);

  const asked = wordsOf(name);
  return candidates
    .map(({ candidate, words }) => ({
      candidate,
      likeness: weightOf([...words].filter((word) => asked.has(word))) / weightOf(new Set([...asked, ...words])),
    }))
    .filter(({ likeness }) => likeness >= 0.3)
    .sort((a, b) => b.likeness - a.likeness || a.candidate.localeCompare(b.candidate))
    .slice(0, 3)
    .map(({ candidate }) => candidate);
}

export function unknownTool(name: string, served: Iterable<string>, howToFind: string): ToolResult {
  const closest = closestNames(name, served);
  const nearest = closest.length > 0 ? ` The closest names here: ${closest.join(', ')}.` : '';
  return refusal(`Unknown tool "${name}".${nearest} ${howToFind}`, { reason: 'unknown_tool' });
}

/**
 * Answers tools/call for the tools a server has registered. registerTool still lists
 * them (tools/list); the SDK's own handler of the call is replaced (2026-12-22),
 * because it answers two refusals by itself, a name it does not know and arguments
 * that do not fit, in its own words and with nothing to hook onto: the agent got a
 * dump of Zod issues where the unified endpoint answers an envelope it can repair
 * the call from, and the log got no reason at all.
 *
 * Call it after the tools are registered: the SDK installs its handler with the
 * first of them.
 */
export function answerToolCalls(server: McpServer, calls: ToolCalls, logger: Logger): void {
  server.server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const call = calls.get(params.name);
    if (!call) return unknownTool(params.name, calls.keys(), 'tools/list names the tools of this server.');
    try {
      return await call(params.arguments);
    } catch (err) {
      // A bug of this worker: every failure of a tool is an answer. The words of the
      // throw are for us, so they go to the log and not to the caller.
      const traceId = tryGetAuthScope()?.traceId;
      logger.error({ trace_id: traceId, event: 'tool_call_threw', tool: params.name, error: String((err as { message?: unknown })?.message ?? err).slice(0, 500) });
      const trace = traceId ? ` with the trace id ${traceId}` : '';
      return refusal(`${params.name} failed inside the MCP server, so whether it ran is not known. If it keeps failing, report it${trace}.`, { reason: 'internal_error' });
    }
  });
}

const EMPTY_LISTS: Record<string, Record<string, unknown>> = {
  'resources/list': { resources: [] },
  'resources/templates/list': { resourceTemplates: [] },
  'prompts/list': { prompts: [] },
};

/**
 * Answers the methods this server has no handler for. It declares no resources and
 * no prompts, and clients ask for the lists all the same, so each gets the empty one.
 * Any other method is what the protocol says a server that does not serve it answers:
 * -32601. That includes `server/discover`, the probe of a client that speaks the
 * 2026-07-28 revision: on this answer it connects with `initialize`, the handshake
 * this server speaks.
 */
export function answerOtherMethods(server: McpServer): void {
  server.server.fallbackRequestHandler = async ({ method }) => {
    const empty = Object.hasOwn(EMPTY_LISTS, method) ? EMPTY_LISTS[method] : undefined;
    if (empty) return empty;
    throw Object.assign(new Error('Method not found'), { code: -32601 });
  };
}
