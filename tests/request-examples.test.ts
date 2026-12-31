import { existsSync, globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseArguments } from '@gtm/mcp-runtime';
import { generate } from '@gtm/mcp-openapi';
import { linkedinPackages } from '@gtm/mcp-linkedin';
import { idPackages } from '@gtm/mcp-id';
import { emailPackages } from '@gtm/mcp-email';
import { calendarsPackages } from '@gtm/mcp-calendars';
import { orchestrationPackages } from '@gtm/mcp-orchestration';

// An example request is one that can be sent, and it shows what we advise.
//
// Without an example of ours a docs renderer makes one up from the schema: every field at once,
// `<string>` for every text and true for every boolean. For an invitation that was a request the
// backend refuses, since it names the person four ways and a route takes one. A definition can carry
// its own (`requestExample`), and here its tool has to take it.
//
// The advice held here is one: an example that invites with a note sets allow_no_note_fallback. The
// flag is false when it is left out, and then an invitation whose note cannot go is refused. That is
// the caller's choice to make, not a surprise to copy out of an example.

const examples = [...linkedinPackages, ...idPackages, ...orchestrationPackages, ...emailPackages, ...calendarsPackages]
  .flatMap((pkg) => pkg.tools)
  .flatMap((tool) => (tool.requestExample ? [{ name: tool.name, tool, example: tool.requestExample }] : []));

type Operation = { operationId: string; requestBody?: { content: Record<string, { example?: unknown }> } };
const operations = generate().documents.flatMap(({ document }) =>
  Object.values(document.paths as Record<string, Record<string, Operation>>).flatMap((path) => Object.values(path)));

/** Where a request gives an invitation a note and does not say what happens when the note cannot go. */
const notesLeftToTheDefault = (value: unknown, at = ''): string[] => {
  if (value === null || typeof value !== 'object') return [];
  const here = 'note' in value && (value as Record<string, unknown>).allow_no_note_fallback !== true ? [at || 'the request itself'] : [];
  return [...here, ...Object.entries(value).flatMap(([key, inner]) => notesLeftToTheDefault(inner, at ? `${at}.${key}` : key))];
};

describe('a request example of the reference', () => {
  it('exists for the requests that invite with a note', () => {
    expect(examples.map(({ name }) => name)).toEqual(expect.arrayContaining(['send_linkedin_connection_request', 'preview_mass_action', 'create_mass_action']));
  });

  it.each(examples)('$name: the tool takes it', ({ tool, example }) => {
    const parsed = parseArguments(tool, example);
    expect(parsed.ok ? [] : parsed.refusal.content).toEqual([]);
  });

  it.each(examples)('$name: a note comes with allow_no_note_fallback', ({ example }) => {
    expect(notesLeftToTheDefault(example)).toEqual([]);
  });

  it.each(examples)('$name: the public spec shows it', ({ name, example }) => {
    expect(operations.find((operation) => operation.operationId === name)?.requestBody?.content['application/json'].example).toEqual(example);
  });
});

// The docs live in a sibling checkout of the monorepo (github.com/gtm-api/docs), as for the reasons
// page: where it is absent this has nothing to read and passes.
const docs = fileURLToPath(new URL('../../../../marketing/docs/gtm.docs/', import.meta.url));

describe('a request example of the docs', () => {
  it.skipIf(!existsSync(docs))('that invites with a note sets allow_no_note_fallback', () => {
    const silent = globSync('**/*.mdx', { cwd: docs, exclude: (name) => name === 'node_modules' }).flatMap((page) =>
      [...readFileSync(docs + page, 'utf8').matchAll(/^[ \t]*```(\w*)[ \t]*(.*)\n([\s\S]*?)^[ \t]*```/gm)]
        .filter(([, language, title, code]) => (language === 'json' && /^(POST|PUT|PATCH) \//.test(title)) || (language === 'bash' && code.includes('curl ')))
        .filter(([, , , code]) => /"note": *"/.test(code) && !/"allow_no_note_fallback": *true/.test(code))
        .map(([, , title]) => `${page}: ${title}`));
    expect(silent).toEqual([]);
  });
});
