import type { RuntimeDeps, ToolDefinition, ToolResult } from '../types';
import type { ToolMiddleware } from '../chain';
import { noteFailure } from '../failure-note';

// Response size budget.
//
// `responseCharBudget` has been plumbed through env.ts since the server was
// built and read by nothing, so the number was a claim, not a control. What it
// was supposed to stop is real: a default page_size=50 search on
// search_linkedin_accounts measures around 0.17 MiB, roughly 46k tokens, and an
// MCP tool result carries its payload TWICE, once as content[].text and once as
// structuredContent, because clients split on which of the two they read.
// Two or three of those calls fill a context window on their own.
//
// Three levers, in order, each one only reached when the one before it was not
// enough. The order is chosen so that the lossless levers run first and nothing
// is ever dropped while a formatting saving is still on the table:
//
//   1. Render the text copy compactly. renderSuccess pretty-prints with two
//      spaces of indent, which on a real search envelope is 20-30% of the
//      bytes. Losing indentation loses nothing, so it is free and it is silent.
//   2. Trim the data page. Rows come off the END of the list, never sampled and
//      never reordered, and the result SAYS how many went and how to get them.
//      A search page is then asked again at the size that fits, so it goes out
//      whole, with its own cursor (the re-ask, at the bottom of this file).
//   3. Nothing left to drop losslessly. Return the payload whole, flagged
//      `over_budget`, and say which knob shrinks it. Blowing the budget while
//      admitting it beats quietly deleting fields out of a single record.
//
// The one thing this never does is drop rows silently. Every trimmed result
// carries a `truncation` block in structuredContent AND a plain-text notice
// ahead of the payload, because the whole failure mode being prevented is an
// agent reasoning over 12 rows while believing it has 50.
//
// One part of an answer is sized by the data and not by the page: the counts
// block of a search (`counts`) and of a metrics answer (`aggregated.counts`),
// which holds one entry per value of every groupable axis over the whole filter.
// An axis keyed by a parent's sid grows with the workspace: on 2026-11-16 an
// email server of 504 mailboxes answered 12 884 characters of
// counts.groups.email_account_sid in every search, 25 768 of this budget over
// the two copies, and search_email_messages asked for 8 rows came back as a page
// of 5 with advice to drop 'include'. No lever here can shrink that block (it is
// not a list, and half a distribution reads as a whole one), so when it takes a
// real share of the budget the notice NAMES it, with its size and its largest
// axis, and when it outweighs what the advice would otherwise blame the advice
// blames it instead of the rows.

/** Lists that are a page of DATA, so dropping the tail loses nothing but data. */
const TRIMMABLE_LISTS = ['items', 'groups'] as const;

// The scrape and enrich actions answer a page as `result.rows` (the search
// envelope's `items`, one level down, next to `result.paging`). Until 2026-09-28
// the trimmer looked at the top level only, so a 134 752-character Sales
// Navigator company page went out whole under "this payload has no row list"
// and never reached the client (the MCP audit report, 17.09 item 14).
const TRIMMABLE_RESULT_LISTS = ['rows'] as const;
const GROUP_MEMBER_LIST = 'result.members.elements';

// Deliberately not trimmable, though both are arrays that can grow:
//   error.blockers  each blocker is an INSTRUCTION (what to resolve before a
//                   delete goes through). Dropping one tells the agent a delete
//                   is unblocked when it is not.
//   pending         each ref is how the agent follows an async action to
//                   completion. Dropping one orphans the work.
// A response that is over budget because of either is lever 3's problem, and
// lever 3 keeps it whole.

export function resultChars(result: ToolResult): number {
  const text = result.content.reduce((n, c) => n + c.text.length, 0);
  const structured = result.structuredContent ? JSON.stringify(result.structuredContent).length : 0;
  return text + structured;
}

/** What the counts block of an answer weighs, when it has one. */
interface CountsWeight {
  /** Where the block sits: `counts` on a search, `aggregated.counts` on metrics. */
  path: string;
  /** Its characters in the result: the compact render, counted in both copies. */
  chars: number;
  /** The axis of its `groups` that holds the most characters, if it has any. */
  largestGroup: string | null;
  largestGroupEntries: number;
}

// The share of the budget from which the counts block is worth a sentence. Below
// it the block is a few hundred characters of enum buckets and naming it would
// only lengthen a notice that is itself counted against the budget.
const COUNTS_NAMED_FROM_SHARE = 0.25;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** The counts block of a search (`counts`) or of a metrics answer (`aggregated.counts`). */
function countsBlockOf(structured: Record<string, unknown>): { path: string; block: Record<string, unknown> } | null {
  if (isRecord(structured.counts)) return { path: 'counts', block: structured.counts };
  const aggregated = structured.aggregated;
  if (isRecord(aggregated) && isRecord(aggregated.counts)) return { path: 'aggregated.counts', block: aggregated.counts };
  return null;
}

function countsWeightOf(structured: Record<string, unknown>): CountsWeight | null {
  const found = countsBlockOf(structured);
  if (!found) return null;
  const { path, block } = found;

  let largestGroup: string | null = null;
  let largestGroupEntries = 0;
  let largestGroupChars = 0;
  if (isRecord(block.groups)) {
    for (const [axis, values] of Object.entries(block.groups)) {
      if (!isRecord(values)) continue;
      const chars = JSON.stringify(values).length;
      if (chars > largestGroupChars) {
        largestGroup = axis;
        largestGroupEntries = Object.keys(values).length;
        largestGroupChars = chars;
      }
    }
  }
  return { path, chars: JSON.stringify(block).length * 2, largestGroup, largestGroupEntries };
}

/** The counts block, when it takes enough of the budget to be named in a notice. */
function namedCounts(structured: Record<string, unknown>, budget: number): CountsWeight | null {
  const counts = countsWeightOf(structured);
  return counts && counts.chars >= budget * COUNTS_NAMED_FROM_SHARE ? counts : null;
}

function countsSentence(counts: CountsWeight, budget: number): string {
  const inside = counts.largestGroup
    ? `: ${counts.path}.groups.${counts.largestGroup} alone holds ${counts.largestGroupEntries} entries`
    : '';
  return (
    `The ${counts.path} block is ${counts.chars} chars against the ${budget}-char budget${inside}. It is ` +
    "computed over the whole filter and not over the page, so neither page_size nor 'include' shrinks it: narrow " +
    `the filter until fewer ${counts.largestGroup ?? 'group'} values are in scope.`
  );
}

/** The structured twin of the sentence, for a client that reads no prose. */
const countsNote = (counts: CountsWeight | null): Record<string, unknown> =>
  counts
    ? {
        counts_block: {
          path: counts.path,
          chars: counts.chars,
          largest_group: counts.largestGroup,
          largest_group_entries: counts.largestGroupEntries,
        },
      }
    : {};

interface TrimmableList {
  /** The list's path as the notice names it: `items`, or `result.rows`. */
  key: string;
  rows: unknown[];
  /** Rebuild the envelope with the list cut to `kept` rows, everything else as it was. */
  withRows: (structured: Record<string, unknown>, kept: unknown[]) => Record<string, unknown>;
}

// Group member cursors are decimal offsets. A shorter page can therefore name
// the first unreturned member, including when the original page was the last.
function groupMemberList(result: Record<string, unknown>): TrimmableList | null {
  const members = result.members;
  if (!isRecord(members) || !Array.isArray(members.elements) || !members.elements.length) return null;
  const { elements, paging } = members;
  if (!isRecord(paging) || typeof paging.page_cursor !== 'string' || !/^\d{1,15}$/.test(paging.page_cursor)) return null;
  const start = Number(paging.page_cursor);
  const unavailable = paging.unavailable_offsets ?? [];
  if (!Array.isArray(unavailable) || !unavailable.every((offset, i) =>
    Number.isSafeInteger(offset) && offset >= start && (i === 0 || offset > unavailable[i - 1])
    && offset < start + elements.length + unavailable.length)) return null;
  if (start + elements.length + unavailable.length - 1 > 999_999_999_999_999) return null;
  return {
    key: GROUP_MEMBER_LIST,
    rows: elements,
    withRows: (envelope, kept) => {
      let next = start + kept.length;
      for (const offset of unavailable) {
        if (offset > next) break;
        next++;
      }
      return {
        ...envelope,
        result: {
          ...result,
          members: {
            ...members,
            elements: kept,
            paging: {
              ...paging, page_size: next - start, next_page_cursor: String(next),
              ...(unavailable.length ? { unavailable_offsets: unavailable.filter(offset => offset < next) } : {}),
            },
          },
        },
      };
    },
  };
}

function findTrimmableList(structured: Record<string, unknown>): TrimmableList | null {
  for (const key of TRIMMABLE_LISTS) {
    const value = structured[key];
    if (Array.isArray(value) && value.length > 1) {
      return { key, rows: value, withRows: (envelope, kept) => ({ ...envelope, [key]: kept }) };
    }
  }
  const result = structured.result;
  if (isRecord(result)) {
    if (structured.action === 'get-group-members' || structured.action === 'get-my-group-connections') return groupMemberList(result);
    for (const key of TRIMMABLE_RESULT_LISTS) {
      const value = result[key];
      if (Array.isArray(value) && value.length > 1) {
        return {
          key: `result.${key}`,
          rows: value,
          withRows: (envelope, kept) => ({
            ...envelope,
            result: { ...(envelope.result as Record<string, unknown>), [key]: kept },
          }),
        };
      }
    }
  }
  return null;
}

function hasCursor(structured: Record<string, unknown>): boolean {
  const pagination = structured.pagination;
  if (!!pagination && typeof pagination === 'object' && 'next_cursor' in pagination) return true;
  // The scrape actions page under result.paging (a cursor, or a page number
  // the caller re-sends as `page`); either way the rest is reachable.
  const result = structured.result;
  const paging = result && typeof result === 'object' ? (result as Record<string, unknown>).paging : undefined;
  return !!paging && typeof paging === 'object' && ('next_cursor' in paging || 'page' in paging);
}

function howToGetTheRest(
  structured: Record<string, unknown>,
  listKey: string,
  kept: number,
  total: number,
  /** false when the rows are not what is oversized: the include hint would send the caller the wrong way. */
  rowsAreTheCause = true,
): string {
  const head =
    `Rows come off the END of the list, never sampled and never reordered, so ${listKey} holds the ` +
    `first ${kept} of the ${total} rows the backend returned for this page.`;
  if (listKey === GROUP_MEMBER_LIST) {
    return `Pass result.members.paging.next_page_cursor as cursor with the same account, group and any search query. ` +
      `It starts at the first member after the ${kept} shown here. Use page_size ${kept} or smaller.`;
  }
  if (!hasCursor(structured)) {
    return (
      `${head} This response has no cursor to resume from, so narrow the filter (or drop entries from ` +
      "'include') until the whole set fits."
    );
  }
  if (listKey.startsWith('result.')) {
    return (
      `${head} Do NOT page on from result.paging to collect the missing rows: that page resumes AFTER ` +
      `row ${total}, so rows ${kept + 1}..${total} would be skipped without a trace. Re-run this exact call ` +
      `with page_size: ${kept} (or smaller) and page on from THAT response, which resumes at row ${kept + 1}. ` +
      'Each re-run is a fresh scrape and spends the bucket again, so pick the page_size once.'
    );
  }
  return (
    `${head} Do NOT follow pagination.next_cursor to collect the missing rows: that cursor resumes AFTER ` +
    `row ${total}, so rows ${kept + 1}..${total} would be skipped without a trace. Re-run this exact call ` +
    `with page_size: ${kept} (or smaller) and then follow next_cursor from THAT response, which resumes at ` +
    `row ${kept + 1}.` +
    (rowsAreTheCause ? " Dropping entries from 'include' shrinks every row and lets more of them fit." : '')
  );
}

interface TruncationBlock extends Record<string, unknown> {
  truncated: boolean;
  over_budget: boolean;
  source: 'mcp_runtime';
  reason: 'response_char_budget';
  list: string | null;
  returned: number | null;
  char_budget: number;
  full_response_chars: number;
  how_to_get_the_rest: string;
}

/**
 * What renders an envelope back into this result, with an optional notice ahead
 * of it. The text block is ours exactly when it is renderSuccess's pretty print
 * of the same envelope. When it is prose plus a structured payload (the preview
 * gate), the prose is kept verbatim and the notice is prepended as its own block
 * instead.
 */
function rendererOf(
  result: ToolResult,
  structured: Record<string, unknown>,
): (envelope: Record<string, unknown>, notice: string | null) => ToolResult {
  const ownsText =
    result.content.length === 1 && result.content[0].text === JSON.stringify(structured, null, 2);

  return (envelope, notice) => {
    const json = JSON.stringify(envelope);
    const content = ownsText
      ? [{ type: 'text' as const, text: notice ? `${notice}\n\n${json}` : json }]
      : notice
        ? [{ type: 'text' as const, text: notice }, ...result.content]
        : result.content;
    return { ...result, content, structuredContent: envelope };
  };
}

/**
 * Bring one tool result under `budget` characters, counting both copies the MCP
 * result carries. Pure, so the tests can hand it a realistic envelope.
 */
export function applySizeBudget(result: ToolResult, budget: number, toolName?: string): ToolResult {
  if (budget <= 0) return result;
  const fullChars = resultChars(result);
  if (fullChars <= budget) return result;

  const structured = result.structuredContent;
  // Prose-only result (a preview refusal, a transport error). There is no
  // second copy to compact and no row list to trim, and cutting prose mid
  // sentence would corrupt the instruction the agent is meant to follow.
  if (!structured) return result;

  const build = rendererOf(result, structured);

  // ── Lever 1: compact render, nothing lost, nothing announced ──────────────
  const compacted = build(structured, null);
  if (resultChars(compacted) <= budget) return compacted;

  const tool = toolName ? { tool: toolName } : {};
  const list = findTrimmableList(structured);

  // ── Lever 3 (no list to trim) ─────────────────────────────────────────────
  if (!list) {
    // The counts block is to blame when it is the larger half of what is left
    // after compacting: a count-only search, or a metrics answer, of a workspace
    // with more values on one axis than the budget holds.
    const counts = countsWeightOf(structured);
    const blamed = counts && counts.chars * 2 > resultChars(compacted) ? counts : null;
    const advice = blamed
      ? `Nothing was dropped: this payload has no row list to trim, and its ${blamed.path} block is what does ` +
        `not fit. ${countsSentence(blamed, budget)}`
      : 'Nothing was dropped: this payload has no row list, so the only way to shrink it here would be to ' +
        "delete fields out of a single record. Drop entries from 'include' to stop eager-loading relations, " +
        'or fetch a smaller unit (one sid at a time).';
    const truncation: TruncationBlock = {
      truncated: false,
      over_budget: true,
      source: 'mcp_runtime',
      reason: 'response_char_budget',
      ...tool,
      list: null,
      returned: null,
      omitted: 0,
      char_budget: budget,
      full_response_chars: fullChars,
      how_to_get_the_rest: advice,
      ...countsNote(blamed),
    };
    const notice =
      `OVER THE RESPONSE BUDGET. This result is ${fullChars} chars against this server's ${budget}-char ` +
      `tool-result budget. ${advice}`;
    return build({ ...structured, truncation }, notice);
  }

  // ── Lever 2: trim the data page ───────────────────────────────────────────
  const total = list.rows.length;
  // Named whenever it takes a real share of the budget, since every character of
  // it is a character the rows did not get; blamed in the rows' place when not
  // even one row fits and the block outweighs that row.
  const counts = namedCounts(structured, budget);
  const countsOutweighARow = !!counts && counts.chars > JSON.stringify(list.rows[0]).length * 2;

  const trimmedAt = (kept: number, overBudget: boolean): Record<string, unknown> => {
    const truncation: TruncationBlock = {
      truncated: true,
      over_budget: overBudget,
      source: 'mcp_runtime',
      reason: 'response_char_budget',
      ...tool,
      list: list.key,
      returned: kept,
      omitted: total - kept,
      rows_on_this_page: total,
      char_budget: budget,
      full_response_chars: fullChars,
      how_to_get_the_rest:
        howToGetTheRest(structured, list.key, kept, total, !(overBudget && countsOutweighARow)) +
        (counts ? ` ${countsSentence(counts, budget)}` : ''),
      ...countsNote(counts),
    };
    return { ...list.withRows(structured, list.rows.slice(0, kept)), truncation };
  };

  const noticeAt = (kept: number, overBudget: boolean): string => {
    const lines = [
      `TRUNCATED BY THE MCP SERVER. The full response was ${fullChars} chars against this server's ` +
        `${budget}-char tool-result budget, so ${list.key} was cut to the first ${kept} of ${total} rows ` +
        `and ${total - kept} were dropped.`,
      howToGetTheRest(structured, list.key, kept, total, !(overBudget && countsOutweighARow)),
    ];
    if (overBudget) {
      lines.push(
        `Even one row does not fit this budget, so this result is still over it at ${kept} row(s). ` +
          (counts && countsOutweighARow
            ? `The rows are not what is oversized. ${countsSentence(counts, budget)}`
            : "Drop entries from 'include': the rows themselves are what is oversized."),
      );
    } else if (counts) {
      lines.push(countsSentence(counts, budget));
    }
    return lines.join('\n');
  };

  const fits = (kept: number): boolean =>
    resultChars(build(trimmedAt(kept, false), noticeAt(kept, false))) <= budget;

  // Monotone in `kept`, so a binary search finds the largest page that fits in
  // log2(total) renders. total itself is known not to fit (lever 1 failed).
  let lo = 1;
  let hi = total - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (fits(mid)) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (best < 0 && list.key === GROUP_MEMBER_LIST) {
    noteFailure({ reason: 'answer_too_large' });
    const advice = 'Retry this page with the same cursor, any search query and page_size 1. If a single member still exceeds the MCP response budget, read that page through REST.';
    return {
      isError: true,
      content: [{ type: 'text', text: advice }],
      structuredContent: {
        truncation: {
          source: 'mcp_runtime', reason: 'response_char_budget', ...tool, list: list.key,
          over_budget: true, returned: 0, omitted: total, char_budget: budget, how_to_get_the_rest: advice,
        },
      },
    };
  }

  // A floor of one row rather than zero. A zero-row page is honest and useless:
  // the agent cannot even see the shape of what it asked for, and it tells us
  // nothing that the over_budget flag does not already say.
  const kept = best > 0 ? best : 1;
  const overBudget = best < 0;
  return build(trimmedAt(kept, overBudget), noticeAt(kept, overBudget));
}

// ── The re-ask ───────────────────────────────────────────────────────────────
// A trimmed page's pagination is still the backend's, and it describes the rows
// the backend sent, not the rows that survived: has_more says false with rows
// missing and next_cursor resumes past them. The notice warns about that, and a
// model reads the notice. A script reads has_more, loses rows and never knows: a
// client walking by cursor over wide rows keeps about one row in ten, and an
// ids-only walk at page_size 500 loses 67 ids of every 500.
//
// Only the backend can mint the cursor of a shorter page, so a search page is
// asked again at the size that fits and THAT page goes out whole: has_more and
// next_cursor are the truth about its rows, and a plain cursor loop collects
// everything. Its price is one more read on a page that did not fit, which also
// spends from the rate limit, since the limiter sits inside this middleware.
//
// Only a read-only tool on the search envelope with a page_size qualifies: a
// second read of our own tables changes nothing and spends no bucket. The
// get_my_latest_* tools sit on the same envelope but ask LinkedIn, and a scrape
// or an enrich page is a fresh paid call each time, so those keep the trimmed
// answer and the recipe.

/** The trimmed answer's block when this page may be asked again, else null. */
function reaskable(
  tool: ToolDefinition,
  trimmed: ToolResult,
): (TruncationBlock & { returned: number }) | null {
  if (tool.envelope !== 'search' || !tool.annotations.readOnlyHint) return null;
  if (!('page_size' in tool.inputSchema.shape)) return null;
  const structured = trimmed.structuredContent;
  if (!structured || !hasCursor(structured)) return null;
  const truncation = structured.truncation as TruncationBlock | undefined;
  if (!truncation?.truncated || truncation.list !== 'items' || truncation.returned === null) return null;
  return truncation as TruncationBlock & { returned: number };
}

/**
 * The page asked again, whole. It is not trimmed a second time: its rows fit a
 * moment ago with a longer notice, so a page over budget here means they grew
 * between the two reads, and blowing the budget while admitting it beats a wrong
 * cursor. The same path carries one row wider than the whole budget.
 */
function shortenedPage(page: ToolResult, first: TruncationBlock, budget: number): ToolResult {
  const structured = page.structuredContent as Record<string, unknown>;
  const rows = structured.items as unknown[];
  const returned = rows.length;
  const counts = namedCounts(structured, budget);
  const countsOutweighTheRows = !!counts && counts.chars > JSON.stringify(rows).length * 2;
  const how = (overBudget: boolean): string =>
    `pagination describes these ${returned} rows, so nothing is skipped: follow next_cursor as usual, and ` +
    `has_more says whether rows remain. Asking page_size: ${returned} on the next call spares this server the ` +
    'second read' +
    (overBudget && countsOutweighTheRows
      ? '.'
      : ", and dropping entries from 'include' shrinks every row and lets more of them fit.") +
    (counts ? ` ${countsSentence(counts, budget)}` : '');

  const block = (overBudget: boolean): TruncationBlock => ({
    truncated: false,
    page_shortened: true,
    over_budget: overBudget,
    source: 'mcp_runtime',
    reason: 'response_char_budget',
    tool: first.tool,
    list: 'items',
    returned,
    omitted: 0,
    full_page_rows: first.rows_on_this_page,
    char_budget: budget,
    full_response_chars: first.full_response_chars,
    how_to_get_the_rest: how(overBudget),
    ...countsNote(counts),
  });
  const notice = (overBudget: boolean): string =>
    `PAGE SHORTENED BY THE MCP SERVER. The full page was ${String(first.rows_on_this_page)} rows and ` +
    `${first.full_response_chars} chars against this server's ${budget}-char tool-result budget, so this answer ` +
    `is a page of ${returned} rows.\n${how(overBudget)}`;

  const build = rendererOf(page, structured);
  const fitting = build({ ...structured, truncation: block(false) }, notice(false));
  if (resultChars(fitting) <= budget) return fitting;
  return build(
    { ...structured, truncation: block(true) },
    `${notice(true)}\nThis page is over the budget all the same, and nothing was dropped from it. ` +
      (counts && countsOutweighTheRows
        ? `The rows are not what is oversized: the ${counts.path} block is, as said above.`
        : "Drop entries from 'include': the rows themselves are what is oversized."),
  );
}

/**
 * Size-budget middleware. Outermost link in the chain, so EVERY result that
 * leaves this server is measured: dispatch payloads, the preview gate's
 * previews, error envelopes with a long field_errors map, and anything a future
 * middleware short-circuits with.
 */
export function makeSizeBudget(deps: RuntimeDeps): ToolMiddleware {
  return async (ctx, next) => {
    const budget = deps.config.responseCharBudget;
    const trimmed = applySizeBudget(await next(ctx), budget, ctx.tool.name);
    const first = reaskable(ctx.tool, trimmed);
    if (!first) return trimmed;

    const page = await next({ ...ctx, args: { ...ctx.args, page_size: first.returned } });

    // A refusal (the rate limit, a backend error) goes out as what it is: the
    // caller retries, where half a page with a wrong cursor would lose rows.
    if (page.isError) return applySizeBudget(page, budget, ctx.tool.name);

    // A backend that ignored page_size answered the page that did not fit, so
    // the first answer and its recipe are still the honest ones.
    const rows = page.structuredContent?.items;
    if (!Array.isArray(rows) || rows.length > first.returned) return trimmed;

    deps.logger.info({
      trace_id: ctx.scope.traceId,
      event: 'page_shortened',
      tool: ctx.tool.name,
      full_page_rows: first.rows_on_this_page,
      rows: rows.length,
      full_response_chars: first.full_response_chars,
    });
    return shortenedPage(page, first, budget);
  };
}
