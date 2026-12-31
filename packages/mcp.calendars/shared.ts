// What every entity file of @gtm/mcp-calendars shares: the route builder and the
// small request helpers. gtm.service.calendars is one deployment per cluster
// behind one public prefix; a call names no server.

import { z } from 'zod';
import type { HttpMethod, RouteMeta } from '@gtm/mcp-runtime/types';
import { filterOp, McpSearchRequestSchema, usageMetaField } from '@gtm/mcp-shared';

/** `_meta`: the tail of every calendar input schema. */
export const calendarsCommon = { ...usageMetaField } as const;

/** A route of gtm.service.calendars. `{sid}` binds to `sid`. */
export const calendarsRoute = (method: HttpMethod, pathTemplate: string): RouteMeta => ({
  service: 'calendars',
  method,
  pathTemplate,
  ...(pathTemplate.includes('{sid}') ? { sidParam: 'sid' } : {}),
});

/** A prefixed sid: 18 characters, e.g. sid('cl_ac_'). */
export const sid = (prefix: string) => z.string().length(18).startsWith(prefix);

type Ops = Parameters<typeof filterOp>[1];

/** A string filter field (a sid, an address, a code) with the operators the backend applies. */
export const str = (ops: Ops) => filterOp(z.string(), ops).optional();
/** A timestamp filter field, ISO 8601. */
export const when = (ops: Ops = ['gte', 'lte', 'gt', 'lt']) => filterOp(z.string(), ops).optional();
/** A yes or no filter field. */
export const flag = () => filterOp(z.boolean(), ['eq']).optional();
/** An enum filter field. */
export const oneOf = <E extends z.ZodEnum<[string, ...string[]]>>(values: E, ops: Ops = ['eq', 'ne', 'in', 'nin']) =>
  filterOp(values, ops).optional();

/**
 * The input of a search tool: the shared request (filter, sort, page_size 0 to
 * 500, cursor). `include` is offered only where the route builds an included
 * block; a route with no include rule refuses the key.
 */
export function searchInput<F extends z.ZodTypeAny>(
  filter: F,
  sortable: z.ZodEnum<[string, ...string[]]>,
  include?: z.ZodEnum<[string, ...string[]]>,
) {
  const request = McpSearchRequestSchema(filter, include, sortable, 500);
  return include ? request : request.omit({ include: true });
}

/**
 * How long a hosted connect link lives from now. The bounds are
 * CalendarConnectLinkDomain's MAX_TTL_HOURS and DEFAULT_TTL_HOURS.
 */
export const ConnectLinkTtlHours = z.number().int().min(1).max(720).nullable().optional()
  .describe('How long the link lives from now, in hours: 1 to 720 (30 days). Default 168 (7 days).');

export const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
/** A write that reaches the person's calendar at its provider. */
export const WRITE_OPEN = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;
