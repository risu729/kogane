import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/** Answers over real RPC, and signs only for the token and properties a real vault accepts. */
const VAULT = `
import { WorkerEntrypoint } from "cloudflare:workers";
export class KoganeLogin extends WorkerEntrypoint {
  async assertion(token, request) {
    const { consumer, url } = this.ctx.props;
    if (token !== "synthetic-token" || consumer !== "kogane") return { status: "refused" };
    if (url !== "https://simple.sbivc.co.jp/login") return { status: "none" };
    return { status: "ok", assertion: { credentialId: "aWQ", clientDataJSON: request.challenge,
      authenticatorData: "ZGF0YQ", signature: "c2ln", userHandle: "dXNlcg" } };
  }
}
export default {};
`;

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      remoteBindings: false,
      miniflare: {
        // The Worker does not read a collection-target var. Shared DATA is the
        // only persist path, including this runtime suite.
        bindings: {
          // Apply the actual operational schema used by all provider leases.
          SCHEDULE_TEST_MIGRATIONS: (
            await readD1Migrations(
              path.join(import.meta.dirname, "../../packages/storage-d1/migrations/core"),
            )
          ).filter((migration) =>
            ["0065_alarm_schedules.sql", "0082_collection_lease_heartbeat.sql"].includes(
              migration.name,
            ),
          ),
        },
        workers: [
          {
            name: "recludat-vault",
            compatibilityDate: "2026-08-30",
            modules: true,
            script: VAULT,
          },
        ],
        serviceBindings: {
          RAW_EVIDENCE_IMPORTER: () =>
            Response.json({ error: "not_used_in_runtime_tests" }, { status: 503 }),
        },
      },
    })),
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
    setupFiles: ["worker-test/site.setup.ts"],
  },
});
