import { describe, expect, it, vi } from 'vitest';
import worker from './index';
import { MOUNTS } from './mounts.config';
import type { Env } from './env';

// What the edge ACTUALLY answers, per config. The unit level is config.test.ts;
// this file is the contract an uptime monitor and an MCP client see.

const KV = { get: async () => null, put: async () => {} } as unknown as KVNamespace;
const LIMITER = { limit: async () => ({ success: true }) } as unknown as RateLimit;
const ORIGIN = 'https://mcp.gtm-api.test';
const ISSUER = 'https://id.gtm-api.test';
const RESOURCE = `${ORIGIN}/mcp`;
const MOUNT = MOUNTS.find((m) => m.facade !== 'toolsets')!.path;

const healthy = (over: Partial<Env> = {}): Env => ({
  ENV_NAME: 'production',
  LINKEDIN_BASE_URL: 'https://linkedin.gtm-api.test',
  ID_BASE_URL: ISSUER,
  ORCHESTRATION_BASE_URL: 'https://orchestration.gtm-api.test',
  EMAIL_BASE_URL: 'https://email.gtm-api.test',
  CALENDARS_BASE_URL: 'https://calendars.gtm-api.test',
  AUTH_MODE: 'jwt',
  AUTH_ISSUER: ISSUER,
  MCP_RESOURCE_URL: RESOURCE,
  PREVIEW_TOKEN_SECRET: 'a-real-32-byte-looking-secret-value',
  COMMIT_TOKENS: KV,
  RATE_LIMIT_CALLS: LIMITER,
  RATE_LIMIT_WRITES: LIMITER,
  ...over,
});

// [env.production.vars] of wrangler.toml as it ships, before anyone fills the
// TODOs in: this is the deploy the audit caught answering 200 with 250 tools.
const asShipped = (): Env => ({
  ENV_NAME: 'production',
  LINKEDIN_BASE_URL: 'https://TODO-linkedin-prod-url',
  ID_BASE_URL: 'https://TODO-id-prod-url',
  ORCHESTRATION_BASE_URL: 'https://TODO-orchestration-prod-url',
  EMAIL_BASE_URL: 'https://TODO-email-prod-url',
  CALENDARS_BASE_URL: 'https://TODO-calendars-prod-url',
  AUTH_MODE: 'jwt',
});

const seg = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
/** A structurally valid HS256 JWT. The edge never checks the signature (the backend guard does). */
const jwt = (payload: Record<string, unknown>): string =>
  `${seg({ alg: 'HS256', typ: 'JWT' })}.${seg(payload)}.signature-checked-by-the-backend`;

const inAnHour = () => Math.floor(Date.now() / 1000) + 3600;
const anHourAgo = () => Math.floor(Date.now() / 1000) - 3600;

const get = (env: Env, path: string) => worker.fetch(new Request(`${ORIGIN}${path}`), env);

const listTools = (env: Env, token?: string) =>
  worker.fetch(
    new Request(`${ORIGIN}${MOUNT}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }),
    env,
  );

const body = async (res: Response) => (await res.json()) as Record<string, never>;

describe('/health', () => {
  it('is 200 and ok when the worker is fully operational', async () => {
    const res = await get(healthy(), '/health');
    const json = await body(res);
    expect(res.status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.problems).toEqual([]);
    expect(Number(json.tools)).toBeGreaterThan(0);
  });

  it('is 503 and fail on the worker as wrangler.toml ships it, and says which vars', async () => {
    const res = await get(asShipped(), '/health');
    const json = await body(res);
    // A Cloudflare health check with the default expected code alerts on this
    // without anyone configuring body matching. That is the point of the code.
    expect(res.status).toBe(503);
    expect(json.status).toBe('fail');
    const problemKeys = (json.problems as unknown as { key: string }[]).map((p) => p.key);
    expect(problemKeys).toEqual(
      expect.arrayContaining([
        'LINKEDIN_BASE_URL',
        'ID_BASE_URL',
        'ORCHESTRATION_BASE_URL',
        'EMAIL_BASE_URL',
        'CALENDARS_BASE_URL',
        'AUTH_ISSUER',
        'MCP_RESOURCE_URL',
      ]),
    );
    // Still reports the catalog: the tools exist, they are just unreachable.
    expect(Number(json.tools)).toBeGreaterThan(0);
  });

  it('is 200 and degraded when it serves with the preview gate off', async () => {
    // Deliberately NOT a 503: reads all work, dangerous tools refuse fail-closed,
    // and a monitor that pages on this would page for a working worker. The
    // `status` field is what a body-matching monitor alerts on.
    const res = await get(healthy({ PREVIEW_TOKEN_SECRET: undefined, COMMIT_TOKENS: undefined }), '/health');
    const json = await body(res);
    expect(res.status).toBe(200);
    expect(json.status).toBe('degraded');
    expect(json.gate).toBe('off');
    expect(json.commit_tokens).toBe('missing');
  });

  it('is never cached', async () => {
    const res = await get(healthy(), '/health');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });
});

describe('OAuth discovery', () => {
  it('serves the protected-resource document when it is configured', async () => {
    const res = await get(healthy(), '/.well-known/oauth-protected-resource');
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({
      resource: RESOURCE,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header'],
    });
  });

  it('fails like the health check instead of answering an empty document', async () => {
    const res = await get(asShipped(), '/.well-known/oauth-protected-resource');
    const json = await body(res);
    expect(res.status).toBe(503);
    expect(json.error).toBe('configuration_error');
    expect(json.missing).toEqual(['MCP_RESOURCE_URL', 'AUTH_ISSUER']);
    // The old answer, which no MCP client can bootstrap from.
    expect(json).not.toHaveProperty('authorization_servers');
    expect(json).not.toHaveProperty('resource');
  });

  it('reports what is missing even in dev, where the worker still serves', async () => {
    const env = healthy({ ENV_NAME: 'local', AUTH_MODE: 'dev', AUTH_ISSUER: undefined });
    expect((await get(env, '/health')).status).toBe(200);
    expect((await get(env, '/.well-known/oauth-protected-resource')).status).toBe(503);
  });
});

describe('a non-dev AUTH_MODE without an issuer cannot serve', () => {
  // The audit's sharpest case. Before this change the worker answered
  // tools/list for this exact request: AUTH_ISSUER and MCP_RESOURCE_URL were
  // absent, so verifier.ts guarded both claim checks on truthiness and skipped
  // them, and an expired token minted by a stranger passed the edge.
  const foreignExpired = jwt({ iss: 'https://attacker.example', exp: anHourAgo() });

  it('refuses the MCP request with 503 rather than serving with the checks off', async () => {
    const res = await listTools(healthy({ AUTH_ISSUER: undefined, MCP_RESOURCE_URL: undefined }), foreignExpired);
    const json = await body(res);
    expect(res.status).toBe(503);
    expect(json.error).toBe('configuration_error');
    expect(json).not.toHaveProperty('result');
    expect((json.problems as unknown as { key: string }[]).map((p) => p.key)).toEqual([
      'AUTH_ISSUER',
      'MCP_RESOURCE_URL',
    ]);
  });

  it('refuses every mount, not just the one that was called', async () => {
    const env = healthy({ AUTH_MODE: 'jwt', AUTH_ISSUER: undefined, MCP_RESOURCE_URL: undefined });
    for (const mount of MOUNTS) {
      const res = await worker.fetch(
        new Request(`${ORIGIN}${mount.path}`, { method: 'POST', body: '{}' }),
        env,
      );
      expect(res.status, mount.path).toBe(503);
    }
  });

  it('refuses AUTH_MODE=dev in a deployed ENV_NAME', async () => {
    const env = healthy({ AUTH_MODE: 'dev', DEV_BEARER: jwt({ iss: ISSUER, exp: inAnHour() }) });
    expect((await listTools(env)).status).toBe(503);
  });
});

describe('the healthy path still serves', () => {
  it('answers tools/list for a token from the configured issuer', async () => {
    const res = await listTools(
      healthy(),
      jwt({ iss: ISSUER, exp: inAnHour(), access_identity: { actor_type: 'user', actor_sid: 'us_mb_1' } }),
    );
    const json = await body(res);
    expect(res.status).toBe(200);
    expect((json.result as unknown as { tools: unknown[] }).tools.length).toBeGreaterThan(0);
  });

  it('enforces iss, aud and exp now that they cannot be switched off', async () => {
    const cases: [string, string][] = [
      ['foreign issuer', jwt({ iss: 'https://attacker.example', exp: inAnHour() })],
      ['expired', jwt({ iss: ISSUER, exp: anHourAgo() })],
      ['wrong audience', jwt({ iss: ISSUER, exp: inAnHour(), aud: 'https://someone-elses-mcp.test/mcp' })],
      ['no iss claim at all', jwt({ exp: inAnHour() })],
    ];
    for (const [label, token] of cases) {
      const res = await listTools(healthy(), token);
      expect(res.status, label).toBe(401);
      expect((await body(res)).error, label).toBe('invalid_token');
    }
  });

  // The production issuer is `https://app.gtm-api.com/id/v4` - a URL WITH a path
  // component, because the API edge path-routes /{svc}/v4 to the backends. Every
  // other test here uses a bare-origin issuer, which cannot tell an exact string
  // match apart from an origin comparison, so this block pins the real shape.
  //
  // The second case is the migration guarantee. Until 2026-07-27 id set no `iss`
  // and jwt-auth defaulted it to the minting request's URL, so real tokens
  // carried `https://app.gtm-api.com/auth/login` (the gateway strips the /id/v4
  // prefix before Laravel sees the path). Those are SAME-ORIGIN, longer-path
  // strings: anything looser than equality would accept them, and accepting them
  // would mean accepting any path on that host.
  describe('the production issuer shape', () => {
    const PROD_ISSUER = 'https://app.gtm-api.com/id/v4';
    const prod = () => healthy({ AUTH_ISSUER: PROD_ISSUER, ID_BASE_URL: PROD_ISSUER });

    it('accepts a token whose iss is the configured path-carrying issuer', async () => {
      const res = await listTools(
        prod(),
        jwt({ iss: PROD_ISSUER, exp: inAnHour(), access_identity: { actor_type: 'user', actor_sid: 'us_mb_1' } }),
      );
      expect(res.status).toBe(200);
    });

    it('refuses the pre-2026-07-27 per-endpoint issuers, and every other same-origin variant', async () => {
      const cases = [
        'https://app.gtm-api.com/auth/login',
        'https://app.gtm-api.com/auth/refresh',
        'https://app.gtm-api.com/oauth/token',
        'https://app.gtm-api.com',
        'https://app.gtm-api.com/id/v4/oauth/token',
        'https://app.gtm-api.com/id/v4/',
      ];
      for (const iss of cases) {
        const res = await listTools(prod(), jwt({ iss, exp: inAnHour() }));
        expect(res.status, iss).toBe(401);
        expect((await body(res)).error, iss).toBe('invalid_token');
      }
    });

    it('advertises the same issuer it verifies against', async () => {
      const json = await body(await get(prod(), '/.well-known/oauth-protected-resource'));
      expect(json.authorization_servers).toEqual([PROD_ISSUER]);
    });
  });

  it('401s a request with no bearer, pointing at the discovery document', async () => {
    const res = await listTools(healthy());
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toContain(`${ORIGIN}/.well-known/oauth-protected-resource`);
  });

  it('keeps the local bare-URL connector working (AUTH_MODE=dev + DEV_BEARER)', async () => {
    const env = healthy({
      ENV_NAME: 'local',
      AUTH_MODE: 'dev',
      // jwt:fake carries an artisan-context iss, which dev mode does not check.
      DEV_BEARER: jwt({ iss: 'artisan', exp: inAnHour(), access_identity: { actor_type: 'user' } }),
    });
    const json = await body(await listTools(env));
    expect((json.result as unknown as { tools: unknown[] }).tools.length).toBeGreaterThan(0);
  });

  it('still routes: an unknown path is a 404, not a config refusal', async () => {
    const res = await worker.fetch(new Request(`${ORIGIN}/mcp/nope`, { method: 'POST', body: '{}' }), healthy());
    expect(res.status).toBe(404);
    expect((await body(res)).error).toBe('not_found');
  });

  it('still answers the CORS preflight', async () => {
    const res = await worker.fetch(new Request(`${ORIGIN}${MOUNT}`, { method: 'OPTIONS' }), asShipped());
    expect(res.status).toBe(204);
  });
});

// The wide event is what a lost call is traced from: where Cloudflare ran the
// request (colo, ray) and what each backend call of the message came to. The
// cases of the notes themselves are in packages/runtime/src/backend-calls.test.ts.
describe('the wide event of a message', () => {
  const token = jwt({ iss: ISSUER, exp: inAnHour(), access_identity: { actor_type: 'user', actor_sid: 'us_mb_1', team_sid: 'ts_tm_1' } });

  /** A request as Cloudflare hands it to the worker: its ray header and its cf.colo. */
  const onCloudflare = (body: unknown, path: string) => {
    const req = new Request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'cf-ray': '8f0000000000000a-AMS' },
      body: JSON.stringify(body),
    });
    Object.defineProperty(req, 'cf', { value: { colo: 'AMS' } });
    return req;
  };

  const wideEvents = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls
      .map(([line]) => (typeof line === 'string' && line.startsWith('{') ? (JSON.parse(line) as Record<string, unknown>) : null))
      .filter((e): e is Record<string, unknown> => e !== null && 'trace_id' in e);

  it('names the colo, the ray and every backend call of a tool call', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              success: true,
              operation: 'search',
              items: [],
              pagination: { next_cursor: null, has_more: false, total_count: 0 },
              applied_filters: {},
              includes: [],
              meta: {},
            }),
            { status: 200, headers: { 'Content-Type': 'application/json', 'cf-ray': '8f0000000000000b-AMS' } },
          ),
      ),
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await worker.fetch(
        onCloudflare(
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_linkedin_accounts', arguments: { page_size: 5 } } },
          '/mcp/linkedin/accounts',
        ),
        healthy(),
      );

      const [event] = wideEvents(log);
      expect(event).toMatchObject({ method: 'tools/call', tool: 'search_linkedin_accounts', ok: true, colo: 'AMS', ray: '8f0000000000000a-AMS' });
      expect(event.backend).toEqual([
        { svc: 'linkedin', kind: 'tool', status: 200, hdr_ms: expect.any(Number), ms: expect.any(Number), ray: '8f0000000000000b-AMS' },
      ]);
    } finally {
      log.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('carries no backend field on a message that made no backend call', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await worker.fetch(onCloudflare({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, MOUNT), healthy());

      const [event] = wideEvents(log);
      expect(event).toMatchObject({ method: 'tools/list', colo: 'AMS', ray: '8f0000000000000a-AMS' });
      expect(event).not.toHaveProperty('backend');
    } finally {
      log.mockRestore();
    }
  });
});

// Why a message was not answered, on its own line: until 2026-12-22 a refused call
// left ok:false and nothing else. One row per reason a caller can meet; the rest of
// the list is in the tests of the gates that note them (packages/runtime/src).
describe('the reason on the wide event', () => {
  const ACCOUNT = 'ln_ac_AAAAAAAAAAAA';
  const OTHER_TEAM = 'ts_tm_BBBBBBBBBBBB';
  const bearer = (actor: string) =>
    jwt({ iss: ISSUER, exp: inAnHour(), access_identity: { actor_type: actor, actor_sid: 'us_mb_1', team_sid: 'ts_tm_AAAAAAAAAAAA' } });

  const answer = (status: number, body: unknown) => async () =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const EMPTY_PAGE = {
    success: true, operation: 'search', items: [], pagination: { next_cursor: null, has_more: false, total_count: 0 }, applied_filters: {}, includes: [], meta: {},
  };

  interface Asked {
    method?: string;
    params?: Record<string, unknown>;
    path?: string;
    actor?: string;
    env?: Partial<Env>;
    backend?: () => Promise<Response>;
  }

  /** Sends one message and answers with what came back, the line it left, and what reached a backend. */
  const send = async ({ method = 'tools/call', params = {}, path = '/mcp', actor = 'agent', env = {}, backend = answer(200, EMPTY_PAGE) }: Asked) => {
    const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit) => backend());
    vi.stubGlobal('fetch', fetchSpy);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const res = await worker.fetch(
        new Request(`${ORIGIN}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer(actor)}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        }),
        healthy(env),
      );
      const answered = (await res.json()) as { error?: { code: number; message: string }; result?: Record<string, unknown> };
      const lines = log.mock.calls.map(([line]) => String(line));
      const event = lines.map((line) => JSON.parse(line) as Record<string, unknown>).find((line) => 'mount' in line && 'ok' in line)!;
      const { ok, reason, code, fields, tool } = event;
      return { status: res.status, answered, raw: lines.join('\n'), why: { ok, reason, code, fields }, tool, sent: fetchSpy.mock.calls };
    } finally {
      log.mockRestore();
      vi.unstubAllGlobals();
    }
  };

  const through = (name: string, args?: Record<string, unknown>, beside: Record<string, unknown> = {}) => ({
    params: { name: 'call_tool', arguments: { name, ...(args ? { arguments: args } : {}), ...beside } },
  });
  const search = (args: Record<string, unknown>) => through('search_linkedin_connection_requests', args);

  it.each<[string, Asked, Record<string, unknown>]>([
    ['a filter field of the wrong shape', search({ filter: { removal_kind: ['accepted'] } }), { reason: 'invalid_arguments', fields: 'filter.removal_kind:invalid_type(array)' }],
    ['a field the tool does not have', search({ filter: { q: 'ann' } }), { reason: 'invalid_arguments', fields: 'filter.q:unknown_key' }],
    ['a filter one level too high', search({ linkedin_account_sid: ACCOUNT }), { reason: 'invalid_arguments', fields: 'linkedin_account_sid:unknown_key' }],
    ['a missing field', through('get_linkedin_account'), { reason: 'invalid_arguments', fields: 'sid:required' }],
    [
      'the same on a domain mount',
      { path: '/mcp/linkedin/network', params: { name: 'search_linkedin_connection_requests', arguments: { page_size: 900 } } },
      { reason: 'invalid_arguments', fields: 'page_size:too_big' },
    ],
    ['a write beside the name', through('delete_webhook', undefined, { sid: 'wh_hk_AAAAAAAAAAAA' }), { reason: 'invalid_arguments', fields: 'sid:outside_arguments' }],
    [
      'a write sent as text',
      { params: { name: 'call_tool', arguments: { name: 'delete_webhook', arguments: '{"sid": "wh_hk_AAAAAAAAAAAA"}' } } },
      { reason: 'invalid_arguments', fields: 'arguments:invalid_type(string)' },
    ],
    ['call_tool without a name', { params: { name: 'call_tool', arguments: { tool: 'x' } } }, { reason: 'invalid_arguments', fields: 'name:required' }],
    ['a listing of no toolset', { params: { name: 'get_toolset_tools' } }, { reason: 'invalid_arguments', fields: 'toolset:required' }],
    ['a toolset that does not exist', { params: { name: 'get_toolset_tools', arguments: { toolset: 'linkedin' } } }, { reason: 'unknown_toolset' }],
    ['a tool that does not exist', through('get_linkedin_connection_request'), { reason: 'unknown_tool' }],
    ['a tool of another mount', { path: '/mcp/linkedin/network', params: { name: 'search_linkedin_messages' } }, { reason: 'unknown_tool' }],
    ['a REST-only route', through('get_webhook_logs_metrics', {}), { reason: 'tool_not_served', code: 'rest_only' }],
    [
      'our own limit',
      { ...search({}), env: { RATE_LIMIT_CALLS: { limit: async () => ({ success: false }) } as unknown as RateLimit } },
      { reason: 'rate_limited', code: 'calls' },
    ],
    ['a team an API key cannot act in', { ...through('search_linkedin_accounts', {}, { team_sid: OTHER_TEAM }), actor: 'api_key' }, { reason: 'team_refused', code: 'api_key_pinned' }],
    [
      'a team the grant does not cover',
      { ...through('search_linkedin_accounts', {}, { team_sid: OTHER_TEAM }), backend: answer(400, { error: 'invalid_target', error_description: 'x' }) },
      { reason: 'team_refused', code: 'invalid_target' },
    ],
    [
      'a team exchange that does not answer',
      {
        ...through('search_linkedin_accounts', {}, { team_sid: OTHER_TEAM }),
        backend: async () => {
          throw new Error('down');
        },
      },
      { reason: 'team_switch_failed' },
    ],
    [
      'a commit token that is not one',
      through('delete_webhook', { sid: 'wh_hk_AAAAAAAAAAAA', commit_token: 'abc' }),
      { reason: 'commit_token_refused', code: 'malformed' },
    ],
    [
      'a preview gate without its secret',
      { ...through('delete_webhook', { sid: 'wh_hk_AAAAAAAAAAAA' }), env: { PREVIEW_TOKEN_SECRET: undefined } },
      { reason: 'preview_gate_unavailable', code: 'not_configured' },
    ],
    [
      'a refusal of the service',
      { ...search({}), backend: answer(429, { success: false, error: { code: 'rate_limited', message: 'Wait.', field_errors: {} } }) },
      { reason: 'backend_4xx', code: 'rate_limited' },
    ],
    [
      'a field the service refuses',
      { ...search({}), backend: answer(422, { success: false, error: { code: 'validation_failed', message: 'x', field_errors: { 'filter.nickname': [{ rule: 'max', message: 'x' }] } } }) },
      { reason: 'backend_4xx', code: 'validation_failed', fields: 'filter.nickname:max' },
    ],
    ['a service that fails', { ...search({}), backend: answer(503, { message: 'x' }) }, { reason: 'backend_5xx', code: 'http_503' }],
    ['an answer that is not JSON', { ...search({}), backend: answer(520, 'error code: 520') }, { reason: 'backend_unreadable', code: 'http_520' }],
    [
      'a service that cannot be reached',
      {
        ...search({}),
        backend: async () => {
          throw new Error('down');
        },
      },
      { reason: 'backend_unreachable' },
    ],
    ['a tool of this worker that fails', through('get_kb_article', { id: 'kb/x' }), { reason: 'tool_failed' }],
  ])('%s', async (_what, asked, line) => {
    const { why, answered } = await send(asked);

    expect(why).toEqual({ ok: false, reason: undefined, code: undefined, fields: undefined, ...line });
    expect(answered.result?.isError).toBe(true);
  });

  it('is not on the line of a call that was answered', async () => {
    const { raw, why } = await send(search({ filter: { linkedin_account_sid: ACCOUNT }, limit: 5 }));

    expect(why.ok).toBe(true);
    expect(raw).not.toMatch(/reason|fields/);
  });

  it('never carries what the caller wrote', async () => {
    const { raw, why } = await send(
      through('send_email_message', { to: [{ name: 'Ann Smith', email: 'not an address' }], 'ann@example.com': 'Hello Ann', subject: { text: 'Salary offer' } }),
    );

    expect(why).toMatchObject({ ok: false, reason: 'invalid_arguments' });
    expect(why.fields).toContain('?:unknown_key');
    expect(raw).not.toMatch(/ann|smith|not an address|hello|salary/i);
  });

  // Calls the API itself answers, which this server refused until 2026-12-22.
  it('sends on the shorthands the services take, written out', async () => {
    const { why, sent } = await send(search({ filter: { linkedin_account_sid: ACCOUNT }, limit: 5, sort: null }));

    expect(why.ok).toBe(true);
    expect(JSON.parse(String(sent[0][1]?.body))).toEqual({ filter: { linkedin_account_sid: { eq: ACCOUNT } }, page_size: 5 });
  });

  // A host that shows its person a delete before it runs reads the commit_token in
  // `arguments`, and lets a call without one through as the preview it is. So a
  // confirmed delete runs from there and from nowhere else.
  it('confirms a delete only by a commit_token a host can read', async () => {
    const sid = 'wh_hk_AAAAAAAAAAAA';
    const preview = await send(through('delete_webhook', { sid }));
    const commit_token = String((preview.answered.result?.structuredContent as Record<string, unknown>).commit_token);
    const deleted = answer(200, { success: true, operation: 'delete', item: { sid }, result: {}, meta: {} });
    const inText = { params: { name: 'call_tool', arguments: { name: 'delete_webhook', arguments: JSON.stringify({ sid, commit_token }) } } };

    for (const asked of [through('delete_webhook', undefined, { sid, commit_token }), through('delete_webhook', { sid }, { commit_token }), inText]) {
      const { why, sent } = await send({ ...asked, backend: deleted });
      expect(why).toMatchObject({ ok: false, reason: 'invalid_arguments' });
      expect(sent).toEqual([]);
    }

    const { why, sent } = await send({ ...through('delete_webhook', { sid, commit_token }), backend: deleted });
    expect(why.ok).toBe(true);
    expect(sent.map(([, init]) => init?.method)).toEqual(['DELETE']);
  });

  it('sends nothing to a backend for a refused call, and shows the call to make', async () => {
    const { sent, answered } = await send(search({ filter: { q: 'ann' } }));

    expect(sent).toEqual([]);
    const text = (answered.result as { content: Array<{ text: string }> }).content[0].text;
    expect(text).toContain('search_linkedin_connection_requests has no text search');
    expect(text).toContain('removal_kind?: {eq|ne|in|nin|is_null: "accepted"|"withdrawn"|"expired"}');
  });

  it('runs a discovery tool called through call_tool', async () => {
    const { why, tool, answered } = await send(through('get_toolset_tools', { toolset: 'linkedin.network' }));

    expect(why.ok).toBe(true);
    expect(tool).toBe('call_tool→get_toolset_tools');
    expect(answered.result?.structuredContent).toMatchObject({ toolset: 'linkedin.network' });
  });
});

// server/discover is a client asking whether we speak the 2026-07-28 revision, and it
// connects right after. What it gets on the wire is the specification's answer and
// stays: HTTP 200 with -32601, since a modern error code would tell the client not to
// fall back to initialize.
describe('a method this server does not serve', () => {
  const ask = async (method: string) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const res = await worker.fetch(
        new Request(`${ORIGIN}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt({ iss: ISSUER, exp: inAnHour(), access_identity: { actor_type: 'agent' } })}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params: {} }),
        }),
        healthy(),
      );
      const event = log.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>).find((line) => line.method === method);
      return { status: res.status, answer: await res.json(), event };
    } finally {
      log.mockRestore();
    }
  };

  it('answers server/discover with method not found, and does not count it as a failure', async () => {
    const { status, answer, event } = await ask('server/discover');

    expect(status).toBe(200);
    expect(answer).toEqual({ jsonrpc: '2.0', id: 7, error: { code: -32601, message: 'Method not found' } });
    expect(event).toMatchObject({ ok: true, reason: 'method_not_found' });
  });

  it.each([
    ['resources/list', { resources: [] }],
    ['resources/templates/list', { resourceTemplates: [] }],
    ['prompts/list', { prompts: [] }],
  ])('answers %s with the empty list', async (method, result) => {
    const { answer, event } = await ask(method);

    expect(answer).toEqual({ jsonrpc: '2.0', id: 7, result });
    expect(event).toMatchObject({ ok: true });
    expect(event).not.toHaveProperty('reason');
  });
});

// The whole chain, through the real worker: what a client that loops on has_more
// and next_cursor gets, and what the backend is asked. The cases of the re-ask
// itself are in packages/runtime/src/middleware/size-budget.test.ts.
describe('a search page over the answer budget', () => {
  const token = jwt({ iss: ISSUER, exp: inAnHour(), access_identity: { actor_type: 'user', actor_sid: 'us_mb_1', team_sid: 'ts_tm_1' } });
  const ROWS = Array.from({ length: 30 }, (_, i) => ({ item: { sid: `row_${String(i).padStart(4, '0')}`, notes: 'n'.repeat(3000) }, included: {} }));

  const callTool = (env: Env, bearer: string, mount: string, name: string, args: Record<string, unknown>) =>
    worker.fetch(
      new Request(`${ORIGIN}${mount}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      env,
    );

  /** A backend over one list: the cursor is an offset, has_more is the truth. */
  const backend = () =>
    vi.fn(async (_url: string, init: RequestInit) => {
      const asked = JSON.parse(String(init.body)) as { page_size: number; cursor?: string };
      const offset = Number(asked.cursor ?? 0);
      const hasMore = offset + asked.page_size < ROWS.length;
      return new Response(
        JSON.stringify({
          success: true,
          operation: 'search',
          items: ROWS.slice(offset, offset + asked.page_size),
          pagination: { next_cursor: hasMore ? String(offset + asked.page_size) : null, has_more: hasMore, total_count: ROWS.length },
          applied_filters: {},
          includes: [],
          meta: {},
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

  const entries: Array<[string, string, string, (args: Record<string, unknown>) => Record<string, unknown>]> = [
    ['on its mount', '/mcp/linkedin/accounts', 'search_linkedin_accounts', (args) => args],
    ['through the facade', '/mcp', 'call_tool', (args) => ({ name: 'search_linkedin_accounts', arguments: args })],
  ];

  it.each(entries)('a has_more loop collects every row %s', async (_how, mount, name, wrap) => {
    const fetchSpy = backend();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const sids: string[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 60; guard++) {
        const res = await callTool(healthy(), token, mount, name, wrap({ page_size: 30, ...(cursor ? { cursor } : {}) }));
        const result = (await body(res)).result as unknown as {
          isError?: boolean;
          structuredContent: { items: Array<{ item: { sid: string } }>; pagination: { has_more: boolean; next_cursor: string | null } };
        };
        expect(result.isError).not.toBe(true);
        sids.push(...result.structuredContent.items.map((row) => row.item.sid));
        if (!result.structuredContent.pagination.has_more) break;
        cursor = result.structuredContent.pagination.next_cursor;
      }
      expect(sids).toEqual(ROWS.map((row) => row.item.sid));

      // The page that did not fit, then the same call at the size that fit.
      const [first, second] = fetchSpy.mock.calls.map(([, init]) => JSON.parse(String(init.body)) as Record<string, unknown>);
      expect(first.page_size).toBe(30);
      expect(second.page_size).toBeLessThan(30);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
