import type { DispatchContext, ToolResult } from './types';
import type { BackendCallError } from './backend-calls';
import { backendFetch } from './backend-client';
import { httpErrorResult, mapErrorEnvelope, transportErrorResult } from './error-map';
import { renderSuccess } from './envelope';
import { type FailureReason, noteBackendFailure, noteFailure } from './failure-note';

const NO_ANSWER: Record<BackendCallError, FailureReason> = {
  timeout: 'backend_timeout',
  network: 'backend_unreachable',
  non_json: 'backend_unreadable',
};

// The generic core handler shared by all 229 tools. Because every backend
// endpoint speaks the same envelope, dispatch is data-driven: it needs nothing
// but the tool's route metadata. Never throws - every failure is an
// isError:true tool result.
export async function dispatch(ctx: DispatchContext): Promise<ToolResult> {
  // Local tools (the support knowledge base) execute in-worker; same
  // middleware chain and envelope contract, no backend hop.
  if (ctx.tool.localHandler) {
    try {
      return renderSuccess(ctx, await ctx.tool.localHandler(ctx));
    } catch (err) {
      noteFailure({ reason: 'tool_failed' });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: false,
              error: {
                code: 'internal_error',
                message: `Local tool failed: ${String((err as { message?: string })?.message ?? err)}`,
              },
            }),
          },
        ],
        isError: true,
      };
    }
  }

  const res = await backendFetch(ctx);

  if (res.kind === 'transport_error') {
    noteFailure({ reason: NO_ANSWER[res.reason], ...(res.status ? { code: `http_${res.status}` } : {}) });
    return transportErrorResult(ctx, res);
  }

  const env = res.envelope as { success?: boolean } | null;
  if (env && env.success === false) {
    noteBackendFailure(res.status, env);
    return mapErrorEnvelope(res.status, env as never, ctx);
  }
  // An HTTP error without the platform envelope (a gateway 502, a framework
  // 4xx minted before any controller ran) must never render as success. It
  // used to: the 2026-08-21 trace-id 422 reached callers as a success-shaped
  // result AND logged ok:true, pointing the debugging at the tool arguments.
  if (res.status >= 400) {
    noteBackendFailure(res.status, res.envelope);
    return httpErrorResult(ctx, res.status, res.envelope);
  }
  const receipt = ctx.tool.writeReceipt;
  if (receipt && !receipt.matches(res.envelope, ctx.args, ctx.scope.traceId)) {
    noteFailure({ reason: 'write_not_confirmed' });
    return {
      isError: true,
      content: [{ type: 'text', text: `The backend did not confirm ${ctx.tool.name}. ${receipt.advice}` }],
    };
  }
  return renderSuccess(ctx, res.envelope);
}
