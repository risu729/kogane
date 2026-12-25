import { VPointSession } from "./session";
import { awaitingReauthentication } from "./scheduled-result";
import { runCollection, outcomeManifest, runReference } from "./collection-runtime";
export { VPointSession };
export { runCollection, alarmCollection } from "./collection-runtime";
export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        ok: true,
        source: "v-point",
        schemaVersion: env.COLLECTOR_SCHEMA_VERSION,
      });
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  },
  async scheduled(_controller, env): Promise<void> {
    const outcome = await runCollection(env);
    const manifest = outcomeManifest(outcome);
    if (manifest.status === "failed" && !awaitingReauthentication(manifest)) {
      throw new Error(`V Point collection failed; ${runReference(outcome)}`);
    }
    // A run whose terminal was not written is not a stored run, whatever the
    // provider outcome was (G1-01).
    if (!outcome.terminal.persisted) {
      throw new Error(`V Point run was not persisted; ${runReference(outcome)}`);
    }
  },
} satisfies ExportedHandler<Env>;
