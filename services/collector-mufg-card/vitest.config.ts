import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";
import { parseJsonc } from "../../scripts/jsonc.ts";

const { services } = parseJsonc(
  readFileSync(new URL("./wrangler.jsonc", import.meta.url), "utf8"),
  "wrangler.jsonc",
) as {
  services: { service: string; entrypoint: string; props: Record<string, string> }[];
};
const recludat = services[0]!;

/** Answers only the token of the test and the properties a real vault would accept. */
const VAULT = `
import { WorkerEntrypoint } from "cloudflare:workers";
export class KoganeLogin extends WorkerEntrypoint {
  async login(token) {
    const { consumer, url } = this.ctx.props;
    if (token !== "synthetic-token" || consumer !== "kogane") return { status: "refused" };
    if (url !== "https://www2.cr.mufg.jp/newsplus/?cardBrand=0011") return { status: "none" };
    return { status: "ok", logins: this.env.LOGINS };
  }
}
export default {};
`;

export default defineConfig({
  plugins: [
    cloudflareTest({
      miniflare: {
        compatibilityDate: "2026-09-07",
        compatibilityFlags: ["nodejs_compat"],
        r2Buckets: ["DATA"],
        bindings: {
          RELEASE_SHA: "0000000000000000000000000000000000000000",
          COLLECTOR_SCHEMA_VERSION: "mufg-card-collector-v1",
          HELD_CARD: "",
        },
        // The binding of wrangler.jsonc, answered by a synthetic vault over real RPC.
        serviceBindings: {
          LOGIN: {
            name: recludat.service,
            entrypoint: recludat.entrypoint,
            props: recludat.props,
          },
        },
        workers: [
          {
            name: recludat.service,
            compatibilityDate: "2026-09-07",
            modules: true,
            script: VAULT,
            bindings: {
              LOGINS: [
                {
                  username: "syntheticuserone",
                  password: "syntheticpassone",
                  fields: { card: "card-syntheticfixture", phoneLast4: "7391" },
                },
                {
                  username: "syntheticusertwo",
                  password: "syntheticpasstwo",
                  fields: { card: "card-syntheticseconds", phoneLast4: "7391" },
                },
              ],
            },
          },
        ],
      },
    }),
  ],
  test: {
    coverage: {
      provider: "istanbul",
      include: ["src/**/*.{ts,tsx,js,mjs}"],
      exclude: ["src/**/*.d.ts"],
      reportsDirectory: "coverage/workerd",
      reporter: ["text", "lcov", "json-summary", "json"],
      reportOnFailure: true,
    },
    include: ["worker-test/**/*.test.ts"],
  },
});
