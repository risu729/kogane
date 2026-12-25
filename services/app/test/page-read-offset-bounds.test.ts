// A page read publishes the largest `offset` its route takes (issue #1628):
// the published maximum is read from `tools/list`, and the route is asked at
// that value and one above it. The route takes the maximum and refuses the
// next value as `invalid_offset`, so the published bound and the route's cap
// are the same number; the tool refuses the next value before any read as its
// schema's `invalid_request`. Nothing here is a real account or amount.
import { beforeAll, describe, expect, it } from "vitest";
import { PAGE_READ_ROUTES } from "../src/page-read-tools";
import { seedRegistry } from "./fixtures";
import { pageReadHarness } from "./page-read-harness";

const page = pageReadHarness("offset-bounds");

beforeAll(seedRegistry);

/** Each page read's position argument, with the route it pages and the other arguments it needs. */
const PAGED = [
  {
    tool: "kogane.identity.read",
    argument: "offset",
    args: { view: "accounts" },
    route: "/api/identity/accounts",
  },
  {
    tool: "kogane.observations.list",
    argument: "offset",
    args: { kind: "transactions" },
    route: "/api/transactions",
  },
  {
    tool: "kogane.observations.list",
    argument: "latestOffset",
    args: { kind: "balances" },
    route: "/api/balances",
  },
  {
    tool: "kogane.rewards.read",
    argument: "offset",
    args: { view: "holdings" },
    route: "/api/v2/rewards/holdings",
  },
  {
    tool: "kogane.events.read",
    argument: "offset",
    args: { view: "activity" },
    route: "/api/v2/activity",
  },
  { tool: "kogane.reports.read", argument: "offset", args: {}, route: "/api/v2/reports" },
  // Only `full` is paged; the unpaged summary refuses a position.
  {
    tool: "kogane.portfolio-valuations.read",
    argument: "offset",
    args: { detail: "full" },
    route: "/api/v2/portfolio-valuations?detail=full",
  },
  {
    tool: "kogane.holding-gains.read",
    argument: "offset",
    args: { view: "latest" },
    route: "/api/v2/holding-gains?view=latest",
  },
  {
    tool: "kogane.bitcoin-gains.read",
    argument: "offset",
    args: { view: "days" },
    route: "/api/v2/bitcoin-gains?view=days",
  },
  {
    tool: "kogane.investment-income.read",
    argument: "offset",
    args: { view: "sales", detail: "full" },
    route: "/api/v2/investment-income?view=sales&detail=full",
  },
  {
    tool: "kogane.collection-quality.read",
    argument: "offset",
    args: {},
    route: "/api/collection-quality",
  },
] as const;

/** The published input schema of every page read `/mcp` lists. */
async function publishedSchemas(): Promise<Map<string, Record<string, any>>> {
  const listed = await page.mcpMessage({ method: "tools/list" });
  const tools = listed["result"].tools as { name: string; inputSchema: Record<string, any> }[];
  return new Map(
    tools
      .filter((tool) => Object.hasOwn(PAGE_READ_ROUTES, tool.name))
      .map((tool) => [tool.name, tool.inputSchema]),
  );
}

describe("a page read's published offset bound is its route's cap", () => {
  it("covers every position argument a page read publishes", async () => {
    const published: string[] = [];
    for (const [name, schema] of await publishedSchemas())
      for (const argument of ["offset", "latestOffset"])
        if (Object.hasOwn(schema["properties"] ?? {}, argument))
          published.push(`${name} ${argument}`);
    expect(published.sort()).toEqual(
      PAGED.map(({ tool, argument }) => `${tool} ${argument}`).sort(),
    );
  });

  for (const { tool, argument, args, route } of PAGED)
    it(`${tool} ${argument}: the route takes the published maximum and refuses one above it`, async () => {
      const schema = (await publishedSchemas()).get(tool);
      expect(schema, tool).toBeDefined();
      const bound = schema!["properties"][argument] as Record<string, unknown>;
      expect(bound["type"]).toBe("integer");
      expect(bound["minimum"]).toBe(0);
      const maximum = bound["maximum"] as number;
      expect(Number.isSafeInteger(maximum), String(maximum)).toBe(true);
      const above = BigInt(maximum) + 1n;

      // The route at the published maximum pages; one above it is its cap's refusal.
      const atMaximum = await page.route(
        `${route}${route.includes("?") ? "&" : "?"}${argument}=${maximum}`,
      );
      expect((atMaximum.body as { error?: string }).error, route).not.toBe("invalid_offset");
      const pastMaximum = await page.route(
        `${route}${route.includes("?") ? "&" : "?"}${argument}=${above}`,
      );
      expect(pastMaximum.status, route).toBe(400);
      expect(pastMaximum.body, route).toMatchObject({ error: "invalid_offset" });

      // The tool at the maximum reaches the route; one above it is the schema's refusal.
      const served = await page.http(tool, { ...args, [argument]: maximum });
      expect(served.status, tool).toBe(atMaximum.status);
      expect(served.body.error, tool).not.toBe("invalid_request");
      const refused = await page.http(tool, { ...args, [argument]: Number(above) });
      expect(refused.status, tool).toBe(400);
      expect(refused.body).toEqual({ error: "invalid_request", refs: [argument] });
      const overMcp = await page.mcp(tool, { ...args, [argument]: Number(above) });
      expect(overMcp.isError).toBe(true);
      expect(overMcp.body).toEqual(refused.body);
    });
});
