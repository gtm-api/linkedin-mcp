import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildRegistry } from '@gtm/mcp-runtime/registry';
import type { ToolDefinition, ToolPackage } from '@gtm/mcp-runtime/types';
import { linkedinPackages } from '@gtm/mcp-linkedin';
import { idPackages } from '@gtm/mcp-id';
import { emailPackages } from '@gtm/mcp-email';
import { calendarsPackages } from '@gtm/mcp-calendars';
import { orchestrationPackages } from '@gtm/mcp-orchestration';

// Coverage gate: the registry and the live backend surface must agree.
//
// The source of truth is fixtures/contract-oracle/{service}.contract.json,
// machine-generated from the running backend by `pnpm oracle:refresh`. The
// public MCP surface is every route under `api/` that is not #[InternalMethod].
//
// This gate is deliberately strict: it reports the raw disagreement, with no
// allowance for accepted debt. The ledger-aware view of the same two facts (the
// debt we have written down, route by route, and which must only shrink) lives
// in oracle-freshness.test.ts.
//
// A service with NO MCP package is carried here with an empty package set rather
// than left out. gtm.service.email was that case until 2026-11-13: skipping it
// would have made its uncovered routes count as zero, which is not the same
// statement as "uncovered, all of them written down". An empty set measures the
// debt exactly the way every other service is measured, and the ratchet then
// holds it from growing while the coverage is missing. @gtm/mcp-email covers the
// whole surface since that day (65 routes, 4 of them REST only), baseline 0.

type ContractRoute = { method: string; uri: string; operation: string | null; internal: boolean };
type Contract = { service: string; entities: Record<string, unknown>; routes: ContractRoute[] };
type OracleRoute = { method: string; uri: string };

const readJson = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));

const ratchet = readJson('../fixtures/contract-oracle/ratchet.json');
const ledger = readJson('../fixtures/contract-oracle/drift-ledger.json');

// The public MCP surface: `api/` routes the backend actually serves. Internal
// routes are excluded because no MCP tool can reach them; hidden_surfaces
// prefixes (drift-ledger.json - deliberately unpublished, gated surfaces that
// must never get tools) are excluded because covering them would be the bug.
// oracle-freshness.test.ts keeps that list honest (a stale prefix fails).
const publicRoutes = (service: string): ContractRoute[] => {
  const contract: Contract = readJson(`../fixtures/contract-oracle/${service}.contract.json`);
  const hiddenPrefixes = Object.keys(ledger[service]?.hidden_surfaces ?? {});
  return contract.routes.filter(
    (r) =>
      r.uri.startsWith('api/') &&
      !r.internal &&
      !hiddenPrefixes.some((p) => r.uri.startsWith(p)),
  );
};

const routeKey = (r: OracleRoute) => `${r.method} ${r.uri}`;
const toolKey = (t: ToolDefinition) => `${t.route.method} ${t.route.pathTemplate.replace(/^\//, '')}`;

const SERVICES: { name: 'linkedin' | 'id' | 'orchestration' | 'email' | 'calendars'; packages: ToolPackage[]; oracle: ContractRoute[]; baseline: number }[] = [
  { name: 'linkedin', packages: linkedinPackages, oracle: publicRoutes('linkedin'), baseline: ratchet.linkedin.baseline },
  { name: 'id', packages: idPackages, oracle: publicRoutes('id'), baseline: ratchet.id.baseline },
  { name: 'orchestration', packages: orchestrationPackages, oracle: publicRoutes('orchestration'), baseline: ratchet.orchestration.baseline },
  { name: 'email', packages: emailPackages, oracle: publicRoutes('email'), baseline: ratchet.email.baseline },
  { name: 'calendars', packages: calendarsPackages, oracle: publicRoutes('calendars'), baseline: ratchet.calendars.baseline },
];

it('registry builds: all v2 invariants hold across every service', () => {
  expect(() => buildRegistry([...linkedinPackages, ...idPackages, ...orchestrationPackages, ...emailPackages, ...calendarsPackages])).not.toThrow();
});

for (const svc of SERVICES) {
  describe(`coverage gate: ${svc.name}`, () => {
    const tools = svc.packages.flatMap((p) => p.tools);
    const oracleKeys = new Set(svc.oracle.map(routeKey));

    it('is measured against a fixture that actually carries a public surface', () => {
      // Guard the guard. Both assertions below read green on an empty oracle, and
      // the tool count is printed so a package set that silently resolved to
      // nothing is visible in the log rather than passing as "everything maps".
      // eslint-disable-next-line no-console
      console.log(`${svc.name}: ${tools.length} registered tools against ${svc.oracle.length} public backend routes.`);
      expect(
        svc.oracle.length,
        `${svc.name}.contract.json holds no public api/ routes, so this gate checked nothing (stale or truncated fixture: run \`pnpm oracle:refresh\`)`,
      ).toBeGreaterThan(0);
    });

    it('every registered tool maps to a real backend route', () => {
      const missing = tools.filter((t) => !oracleKeys.has(toolKey(t))).map((t) => `${t.name} -> ${toolKey(t)}`);
      expect(
        missing,
        `${svc.name}: these tools point at routes the backend does not serve. Retire or repoint the tool (run \`pnpm oracle:refresh\` first if the fixture may be behind).`,
      ).toEqual([]);
    });

    it('every previewRoute points at a route the backend serves', () => {
      // The dry run is fail-open (runtime/src/middleware/preview-gate.ts): a route the
      // backend dropped reads as "unanswered" on every preview, so what the confirm
      // would do, the money included, would go quiet with nothing failing.
      const missing = tools
        .filter((t) => t.previewRoute && !oracleKeys.has(`${t.previewRoute.method} ${t.previewRoute.pathTemplate.replace(/^\//, '')}`))
        .map((t) => `${t.name} -> ${t.previewRoute?.method} ${t.previewRoute?.pathTemplate}`);
      expect(
        missing,
        `${svc.name}: these tools run their dry run on a route the backend does not serve. Repoint or drop the previewRoute (run \`pnpm oracle:refresh\` first if the fixture may be behind).`,
      ).toEqual([]);
    });

    it('uncovered routes stay within the ratchet baseline (must only decrease)', () => {
      const covered = new Set(tools.map(toolKey));
      // A null operation means the controller method carries no #[ApiMethod]:
      // it is deliberately not an MCP surface, so it can never be "covered" and
      // must not sit in the ratchet forever.
      const uncovered = svc.oracle.filter((r) => r.operation !== null && !covered.has(routeKey(r)));
      if (uncovered.length < svc.baseline) {
        // eslint-disable-next-line no-console
        console.log(
          `${svc.name}: ${uncovered.length} uncovered < baseline ${svc.baseline}, lower ratchet.${svc.name}.baseline to ${uncovered.length}.`,
        );
      }
      expect(
        uncovered.length,
        `${svc.name} uncovered:\n${uncovered.map(routeKey).sort().join('\n')}`,
      ).toBeLessThanOrEqual(svc.baseline);
    });
  });
}
