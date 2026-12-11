import { logEvent, logFailure, logStage, type CollectionStage } from "./diagnostics";
import { isCollectorRecipient } from "./email";
import { VPointSession } from "./session";
import { awaitingReauthentication } from "./scheduled-result";
import { persistVPointPayEmailRun } from "./shared-run";
import {
  parseVPointPayEmail,
  prepareVPointPayEmail,
  shouldForwardToMailbox,
} from "./vpoint-pay-email";
import { runCollection, outcomeManifest, runReference } from "./collection-runtime";
import { vPointTrace } from "./trace";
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
  async email(message, env, _ctx): Promise<void> {
    const emailRunId = crypto.randomUUID();
    let persistFailure: string | null = null;
    let stage: CollectionStage = "email-receive";
    // A failure also writes a `collector-trace` line with its first line
    // (ADR 0135); the addresses are registered before any line.
    const trace = vPointTrace(emailRunId, [
      message.from,
      message.to,
      env.VPOINT_EMAIL_RECIPIENT,
      env.VPOINT_PAY_EMAIL_RECIPIENT,
      env.VPOINT_EMAIL_FORWARD_TO,
      env.VPOINT_MEMBER_NUMBER,
    ]);
    const onStage = (next: CollectionStage) => {
      stage = next;
      trace.setStage(next);
      logStage(emailRunId, stage);
    };
    onStage(stage);
    try {
      const payRecipient = requiredSecret(
        env.VPOINT_PAY_EMAIL_RECIPIENT,
        "VPOINT_PAY_EMAIL_RECIPIENT",
      );
      // Authentication-code mail reaches this Worker only through Fumi's owner
      // offer (ADR 0111, amendment 2026-12-11); this handler stores V Point Pay
      // notifications and forwards the rest.
      const isPayTarget = isCollectorRecipient(message.to, [payRecipient]);
      const raw = isPayTarget ? await new Response(message.raw).arrayBuffer() : null;
      onStage("email-parse");
      const payEmail = raw ? await parseVPointPayEmail(raw) : null;
      if (payEmail) {
        onStage("email-store");
        {
          const prepared = await prepareVPointPayEmail({
            parsed: payEmail,
            envelopeFrom: message.from,
            envelopeTo: message.to,
            expectedRecipient: payRecipient,
          });
          const persisted = await persistVPointPayEmailRun(
            env.DATA,
            prepared,
            env.COLLECTOR_SCHEMA_VERSION,
          );
          logEvent({
            event: "vpoint-pay-email-persisted",
            runId: emailRunId,
            eventType: prepared.event.eventType,
            terminalOutcome: persisted.outcome,
            terminalKey: persisted.terminalKey,
            terminalDigest: persisted.terminalDigest,
          });
          // A redelivered notification is the same run with the same digest,
          // so `already_persisted` is the expected duplicate answer; anything
          // else wrote no terminal and must not pass as archived.
          if (persisted.outcome !== "persisted" && persisted.outcome !== "already_persisted") {
            persistFailure = persisted.outcome;
          }
        }
      }
      let forwardError: unknown = null;
      if (shouldForwardToMailbox(payEmail)) {
        try {
          onStage("email-forward");
          await message.forward(
            requiredSecret(env.VPOINT_EMAIL_FORWARD_TO, "VPOINT_EMAIL_FORWARD_TO"),
          );
        } catch (error) {
          forwardError = error;
          trace.failure(stage, error);
          logFailure(emailRunId, stage, error);
        }
      }
      if (forwardError) {
        stage = "email-forward";
        trace.setStage(stage);
        throw forwardError;
      }
      if (persistFailure) {
        stage = "email-store";
        trace.setStage(stage);
        throw new Error(`V Point Pay notification was not persisted; outcome=${persistFailure}`);
      }
      logEvent({ event: "vpoint-email-handled", runId: emailRunId, status: "success" });
    } catch (error) {
      if (stage !== "email-forward") {
        trace.failure(stage, error);
        logFailure(emailRunId, stage, error);
      }
      // oxlint-disable-next-line preserve-caught-error -- Raw mail/provider exceptions must not cross the handler boundary; safe diagnostics are already logged.
      throw new Error(`V Point email handling failed; runId=${emailRunId}; stage=${stage}`);
    }
  },
} satisfies ExportedHandler<Env>;
function requiredSecret(value: string | undefined, name: string): string {
  if (!value) throw new Error(`Missing Worker secret: ${name}`);
  return value;
}
