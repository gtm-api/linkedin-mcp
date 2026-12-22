import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { UsageMetaSchema } from '@gtm/mcp-shared';
import type { Registry } from './registry';
import type { ResolvedMount } from './mounts';
import type { DispatchContext, RuntimeDeps, ToolAnnotations, ToolResult } from './types';
import { getAuthScope } from './auth-scope';
import { argumentsMeant, isKeyOf, outsideArgumentsRefusal, parseArguments, registeredShape, TeamSidOverride, toolOwnsTeamSid, validationFailedResult } from './input-schema';
import { FILTER_LEGEND, hasOperatorFilter, inputSignature } from './input-signature';
import { refusal, type ToolCall, type ToolCalls, unknownTool } from './tool-calls';
import { PACING_CONTRACT, toolDescription, withAffordances } from './tool-description';

// The unified facade: 3 meta-tools over the whole registry, for clients that
// want one URL instead of mounting each domain. `call_tool` re-enters the SAME
// middleware chain + dispatch as a direct call, so preview-gate / rate-limit /
// redaction are never bypassed, and it reads `arguments` through the same
// parseArguments as a domain mount. That parse is not a nicety: `arguments`
// arrives as an opaque object, so without it every bound the schema states would
// be enforced on the per-domain URLs and unenforced on /mcp, which is the URL a
// production client mounts.
//
// For the same reason the client has never seen the tool's schema when it calls:
// tools/list on this URL describes the three meta-tools. The listing is where it
// reads the arguments, and until 2026-12-22 the listing named them without saying
// what they hold, so every filter was a guess.

/** The id of a mount as a toolset, from its path. A client may name it either way, or with `mcp` in front. */
const toolsetIdOf = (path: string) => path.trim().replace(/^\/?(mcp[/.])?/, '').replace(/\//g, '.');
const toolsetId = (m: ResolvedMount) => toolsetIdOf(m.config.path);

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const DISCOVERY_TOOLS: readonly string[] = ['list_toolsets', 'get_toolset_tools'];
const HOW_TO_FIND = 'list_toolsets and get_toolset_tools find a tool by its domain.';

/** What a lite listing leaves out, said in the listing itself, where the agent picks the tool it will call. */
const ARGUMENTS_NOTE = 'Not in this listing. Read them before the first call of a tool: the same request with verbose:true shows what each tool takes.';

export function registerFacadeTools(
  server: McpServer,
  catalog: ResolvedMount[],
  registry: Registry,
  deps: RuntimeDeps,
  run: (ctx: DispatchContext) => Promise<ToolResult>,
): ToolCalls {
  const byToolset = new Map(catalog.map((m) => [toolsetId(m), m]));
  const toolsetIds = `The toolset ids: ${[...byToolset.keys()].join(', ')}.`;
  const calls: ToolCalls = new Map();

  /** Registers one meta-tool. `note` closes a refusal of its own arguments; `raw` still holds the keys the parse dropped. */
  const serve = (
    name: string,
    config: { description: string; inputSchema: z.ZodRawShape; annotations: ToolAnnotations },
    answer: (args: Record<string, unknown>, raw: Record<string, unknown>) => Promise<ToolResult>,
    note?: string,
  ): void => {
    const inputSchema = z.object(config.inputSchema);
    const call: ToolCall = async (raw = {}) => {
      const parsed = inputSchema.safeParse(argumentsMeant(config.inputSchema, raw));
      return parsed.success ? answer(parsed.data, raw) : validationFailedResult({ name, inputSchema, dangerous: false }, parsed.error, note);
    };
    server.registerTool(name, config, call);
    calls.set(name, call);
  };

  serve(
    'list_toolsets',
    {
      description:
        'List the available toolsets (domains) on this server. Each toolset groups related tools (e.g. linkedin.messaging, id.billing). Start here, then get_toolset_tools to inspect one, then call_tool to run a tool. Requires OAuth authorization (Bearer token).',
      inputSchema: { _meta: UsageMetaSchema.optional() },
      annotations: { title: 'List toolsets', ...RO },
    },
    async (): Promise<ToolResult> => {
      const toolsets = catalog.map((m) => ({
        toolset: toolsetId(m),
        title: m.config.name,
        description: (m.config.instructions ?? '').split('\n')[0],
        tool_count: m.tools.length,
      }));
      return { content: [{ type: 'text', text: JSON.stringify({ toolsets }, null, 2) }], structuredContent: { toolsets } };
    },
  );

  serve(
    'get_toolset_tools',
    {
      description:
        'List the tools in a toolset. Default (lite) returns name + title + one-line summary; pass verbose:true for full descriptions, safety flags and the arguments each tool takes, which is what to read before the first call of a tool. Run one via call_tool.',
      inputSchema: {
        toolset: z.string().describe('Toolset id from list_toolsets, e.g. "linkedin.messaging".'),
        verbose: z.boolean().optional().describe('Include full descriptions + the arguments of each tool.'),
        _meta: UsageMetaSchema.optional(),
      },
      annotations: { title: 'Get toolset tools', ...RO },
    },
    async (args): Promise<ToolResult> => {
      const key = toolsetIdOf(String(args.toolset));
      const mount = byToolset.get(key);
      if (!mount) return refusal(`Unknown toolset "${key}". ${toolsetIds}`, { reason: 'unknown_toolset' });
      const verbose = args.verbose === true;
      const tools = mount.tools.map((t) =>
        verbose
          ? {
              name: t.name,
              title: t.annotations.title,
              description: toolDescription(t),
              dangerous: t.dangerous,
              // Not read-only + open world = the call drives the account's live
              // LinkedIn session (a cold browser start included), which a client
              // that auto-approves reads must see HERE: the facade registers three
              // meta-tools, so per-tool MCP annotations never reach it.
              read_only: t.annotations.readOnlyHint,
              open_world: t.annotations.openWorldHint,
              paced_bucket: t.pacedBucket ?? null,
              availability: t.availability,
              // registeredShape, not t.inputSchema.shape: a dangerous tool also
              // takes commit_token, and call_tool parses against exactly this
              // set, so listing anything else would misdescribe the call.
              params: Object.keys(registeredShape(t)),
              arguments: inputSignature(registeredShape(t)),
            }
          : { name: t.name, title: t.annotations.title, summary: withAffordances(t.description.split('\n')[0].slice(0, 160), t) },
      );
      const listing = {
        toolset: key,
        ...(verbose ? {} : { arguments: ARGUMENTS_NOTE }),
        ...(mount.tools.some((t) => hasOperatorFilter(registeredShape(t))) ? { filters: FILTER_LEGEND } : {}),
        ...(mount.tools.some((t) => t.pacedBucket) ? { pacing: PACING_CONTRACT } : {}),
        tools,
      };
      return { content: [{ type: 'text', text: JSON.stringify(listing, null, 2) }], structuredContent: listing };
    },
    toolsetIds,
  );

  serve(
    'call_tool',
    {
      description:
        'Invoke a tool by name (discovered via get_toolset_tools) with its arguments object. Behaves exactly like calling the tool on its domain mount. Dangerous tools still require the two-step preview→confirm (pass commit_token inside arguments on the confirm call). To act in another of your teams, set the top-level team_sid: the edge swaps the token for that team (the OAuth grant must cover it); every response echoes the team it ran in as meta.team_sid.',
      inputSchema: {
        name: z.string().describe('Exact tool name.'),
        arguments: z.record(z.unknown()).optional().describe("The tool's arguments object, as get_toolset_tools with verbose:true shows it."),
        team_sid: TeamSidOverride.optional(),
        _meta: UsageMetaSchema.optional(),
      },
      annotations: { title: 'Call tool', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args, raw): Promise<ToolResult> => {
      const name = String(args.name);
      const given = (args.arguments ?? {}) as Record<string, unknown>;
      // The two discovery tools answer here as well: an agent that runs
      // everything through call_tool runs them through it too, and there is
      // nothing in that to refuse.
      const discovery = DISCOVERY_TOOLS.includes(name) ? calls.get(name) : undefined;
      if (discovery) return discovery(given);

      const entry = registry.byName.get(name);
      if (!entry) {
        const served = [...registry.byName.values()].filter(({ tool }) => tool.surface !== 'api').map(({ tool }) => tool.name);
        return unknownTool(name, [...DISCOVERY_TOOLS, ...served], HOW_TO_FIND);
      }
      // A REST-only definition (surface api, 2026-11-06) is in the registry for
      // the generator and the gates, on no mount and in no toolset listing; the
      // facade must not be the one door that still runs it.
      if (entry.tool.surface === 'api') {
        return refusal(
          `"${name}" is REST only: no MCP tool serves this route, call it on the REST API (docs.gtm-api.com/api-reference). ${HOW_TO_FIND}`,
          { reason: 'tool_not_served', code: 'rest_only' },
        );
      }
      // A key of the tool written beside `name` belongs in `arguments`. The parse
      // above drops it, and until 2026-12-22 a search whose filter stood there
      // answered every row of the team as if it had been asked for them.
      const beside = Object.entries(raw).filter(([key]) => !(key in args) && !Object.hasOwn(given, key) && isKeyOf(entry.tool, key));
      if (!entry.tool.annotations.readOnlyHint) {
        const outside = outsideArgumentsRefusal(entry.tool, beside.map(([key]) => key), typeof raw.arguments === 'string');
        if (outside) return outside;
      }
      // The team-scope override: the top-level `team_sid` param, or - the
      // natural agent gesture - `arguments.team_sid` on a tool that does not
      // own the field, lifted out BEFORE the parse (the tool schema would
      // silently strip it otherwise, which is exactly how the 2026-08-19
      // wrong-team incident stayed invisible). Tools whose own contract has a
      // team_sid body field (toolOwnsTeamSid) keep it: entity data, not
      // transport.
      let override = typeof args.team_sid === 'string' ? args.team_sid : undefined;
      let rawArgs = { ...Object.fromEntries(beside), ...given };
      if (override === undefined && !toolOwnsTeamSid(entry.tool) && 'team_sid' in rawArgs) {
        const { team_sid: lifted, ...rest } = rawArgs;
        const liftParse = z.object({ team_sid: TeamSidOverride }).safeParse({ team_sid: lifted });
        if (!liftParse.success) return validationFailedResult(entry.tool, liftParse.error);
        override = liftParse.data.team_sid;
        rawArgs = rest;
      }

      const parsed = parseArguments(entry.tool, rawArgs);
      if (!parsed.ok) return parsed.refusal;

      const ctx: DispatchContext = {
        tool: entry.tool,
        args: parsed.args,
        scope: getAuthScope(),
        deps,
        ...(override !== undefined ? { teamSidOverride: override } : {}),
      };
      return run(ctx);
    },
  );
  return calls;
}
