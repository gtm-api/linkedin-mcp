import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ToolDefinition } from '@gtm/mcp-runtime/types';
import { fieldsOf, operatorsOf } from '@gtm/mcp-runtime';
import { linkedinPackages } from '@gtm/mcp-linkedin';
import { idPackages } from '@gtm/mcp-id';
import { emailPackages } from '@gtm/mcp-email';
import { calendarsPackages } from '@gtm/mcp-calendars';
import { orchestrationPackages } from '@gtm/mcp-orchestration';
import { supportPackages } from '@gtm/mcp-support';

// Description gate: a call shown in a tool's description is a call its schema takes.
//
// On the unified endpoint an agent picks a tool by its description and used to write
// the call from it too. search_linkedin_connection_requests promised a filter.q the
// tool never had, and search_webhook_logs showed include=webhook for a list: both were
// among the most refused tools in the log this gate came from (2026-12-22).

const tools: ToolDefinition[] = [...linkedinPackages, ...idPackages, ...orchestrationPackages, ...emailPackages, ...calendarsPackages, ...supportPackages]
  .flatMap((pkg) => pkg.tools);

const filterOf = (tool: ToolDefinition): z.ZodRawShape => fieldsOf(tool.inputSchema.shape.filter) ?? {};

/** Every `filter {...}` example of a text, read as JSON. */
const filterExamples = (text: string): string[] =>
  [...text.matchAll(/filter:? (?=\{")/g)].map(({ index, 0: lead }) => {
    let depth = 0;
    const from = index + lead.length;
    for (let at = from; at < text.length; at += 1) {
      if (text[at] === '{') depth += 1;
      if (text[at] === '}' && --depth === 0) return text.slice(from, at + 1);
    }
    return text.slice(from);
  });

const problems = (check: (tool: ToolDefinition) => string[]) => tools.flatMap((tool) => check(tool).map((problem) => `${tool.name}: ${problem}`));

describe('a description shows only calls the schema takes', () => {
  // A tool without a filter speaks of another tool's.
  it('names no filter field the tool does not have', () => {
    expect(
      problems((tool) => {
        const fields = fieldsOf(tool.inputSchema.shape.filter);
        return fields ? [...tool.description.matchAll(/\bfilter\.([a-z_]+)/g)].filter(([, field]) => !Object.hasOwn(fields, field)).map(([shown]) => shown) : [];
      }),
    ).toEqual([]);
  });

  it('writes a filter example the tool would accept', () => {
    expect(
      problems((tool) =>
        filterExamples(tool.description)
          .filter((example) => {
            const filter = tool.inputSchema.shape.filter;
            const value = JSON.parse(example.replace(/<[^>]*>/g, 'x')) as Record<string, Record<string, unknown>>;
            const known = Object.entries(value).every(([field, operators]) => {
              const taken = operatorsOf(filterOf(tool)[field]);
              return taken !== null && Object.keys(operators).every((operator) => taken.includes(operator));
            });
            return !filter || !known || !filter.safeParse(value).success;
          }),
      ),
    ).toEqual([]);
  });

  it('writes include as the list it is', () => {
    expect(problems((tool) => (tool.description.match(/\binclude ?[=:] ?(?!\[)[a-z_]+/g) ?? []).map(String))).toEqual([]);
  });

  it('writes no operator as a dotted key', () => {
    expect(
      problems((tool) =>
        [...tool.description.matchAll(/\b([a-z_]+)\.(?:eq|ne|in|nin|gte|lte|gt|lt|is_null|contains|contains_any)\b/g)]
          .filter(([, field]) => Object.hasOwn(filterOf(tool), field))
          .map(([shown]) => shown),
      ),
    ).toEqual([]);
  });
});
