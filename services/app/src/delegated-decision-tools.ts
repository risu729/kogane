// R2 MCP decisions share the owner's immutable plan, approval and commit services.
import { z } from "zod";
import { AUDIT_ID } from "../../../packages/application/src/audit/vocabulary";
import {
  confirmDelegatedOperation,
  prepareDelegatedOperation,
  delegatedCan,
  DelegatedOperationError,
  d1CommandStore,
  executionFor,
  loadPlan,
  previewApproval,
  previewCommit,
  readOwnApproval,
  getReceipt,
  statusForCommandError,
  replayDelegatedConfirmation,
  DECISION_CAPABILITIES,
  decisionCapability,
  decisionFamilyOf,
  type DelegationCapability,
  type DecisionRefusal,
  type DelegationResolution,
  type OperationCall,
  operationOfTool,
} from "../../../packages/application/src/index";
import type { ToolResult } from "./agent-service";
import { HttpError } from "./http";
import { parseRequest } from "./ops-api";
import { commandsEnabled } from "./command-api";
import { RELEASE_OVERRIDE_NOTE } from "./delegated-command-tools";
import { upstreamOutcome, UpstreamLost } from "./audit";
import { mcpInputSchema } from "./mcp-input-schema";

const ID = z.string().regex(/^[0-9a-f]{64}$/u);
const KEY = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u);
const CFM = z.string().regex(/^cfm_[0-9a-f]{64}$/u);
const common = { step: z.enum(["prepare", "confirm"]), confirmationDigest: CFM.optional() };
const schemas = {
  kogane_command_approve: z.strictObject({
    ...common,
    planId: ID,
    planDigest: ID,
    scope: z.array(z.string().min(1).max(512)).max(50).default([]),
    idempotencyKey: KEY,
  }),
  kogane_command_commit: z.strictObject({
    ...common,
    planId: ID,
    approvalId: z.string().regex(/^ap_[0-9a-f]{64}$/u),
    operationId: KEY,
    revertsAuditId: z.string().regex(AUDIT_ID).optional(),
  }),
};
export type DelegatedDecisionTool = keyof typeof schemas;
/** Derived from `DECISION_FAMILIES`, the list every decision gate reads. */
export const EXECUTABLE_DECISION_CAPABILITIES = DECISION_CAPABILITIES;
export function isDelegatedDecisionTool(name: string): name is DelegatedDecisionTool {
  return Object.hasOwn(schemas, name);
}
const descriptors = Object.entries(schemas).map(([name, schema]) => {
  const inputSchema = mcpInputSchema(schema);
  return {
    name,
    title: operationOfTool(name)!,
    description:
      "Prepare a pinned owner-equivalent decision, then confirm its exact digest within ten minutes. Preparation changes no adopted state. Reversal is a new explicit decision, never deletion of history. " +
      RELEASE_OVERRIDE_NOTE,
    inputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  };
});
export function delegatedDecisionTools(env: Env, resolution: DelegationResolution) {
  return commandsEnabled(env) &&
    env.PIPELINE &&
    resolution.ok &&
    EXECUTABLE_DECISION_CAPABILITIES.some((c) => resolution.principal.capabilities.includes(c))
    ? descriptors
    : [];
}
/** The capability deciding a plan of `kind` needs; refused for a family outside `DECISION_FAMILIES`. */
export function decisionCapabilityFor(kind: string): DelegationCapability {
  const family = decisionFamilyOf(kind);
  if (family !== null) return decisionCapability(family);
  throw new DelegatedOperationError("operation_not_delegable");
}
/** A lifecycle refusal as the Processor's route answers it: its status, its code, its refs. */
function refusal(check: DecisionRefusal): ToolResult {
  return {
    status: statusForCommandError(check.error),
    body: check.refs ? { error: check.error, refs: check.refs } : { error: check.error },
  };
}

export async function callDelegatedDecisionTool(
  name: DelegatedDecisionTool,
  body: unknown,
  env: Env,
  resolution: DelegationResolution,
  audit: OperationCall,
): Promise<ToolResult> {
  if (!resolution.ok)
    return {
      status: resolution.code === "delegation_misconfigured" ? 503 : 403,
      body: { error: resolution.code },
    };
  try {
    if (!commandsEnabled(env)) throw new HttpError(403, "commands_disabled");
    const principal = resolution.principal;
    if (!EXECUTABLE_DECISION_CAPABILITIES.some((c) => principal.capabilities.includes(c)))
      throw new DelegatedOperationError("capability_not_delegated");
    if (!env.PIPELINE || typeof env.PIPELINE.fetch !== "function")
      throw new HttpError(503, "command_executor_unavailable");
    const parsed = parseRequest<z.infer<(typeof schemas)[DelegatedDecisionTool]>>(
      schemas[name],
      body ?? {},
    );
    audit.delegate(principal, executionFor(principal));
    const store = d1CommandStore(env.DB);
    const plan = await loadPlan(store, parsed.planId);
    if (!plan) throw new HttpError(404, "plan_not_found");
    const cap = decisionCapabilityFor(plan.kind);
    delegatedCan(principal, cap);
    const { step, confirmationDigest, ...payload } = parsed;
    const key = "operationId" in payload ? payload.operationId : payload.idempotencyKey;
    const revertsAuditId = "revertsAuditId" in payload ? payload.revertsAuditId : undefined;
    const intent = {
      idempotencyKey: key,
      payload,
      targetRef: `plan:${plan.planId}`,
      scope: null,
      ...(revertsAuditId ? { revertsAuditId } : {}),
    };
    if (step === "prepare" && confirmationDigest) throw new HttpError(400, "invalid_request");
    if (step === "confirm") {
      if (!confirmationDigest) throw new DelegatedOperationError("confirmation_required");
      const replay = await replayDelegatedConfirmation(
        store,
        audit,
        principal,
        cap,
        intent,
        confirmationDigest,
      );
      if (replay) {
        let result: unknown;
        if (name === "kogane_command_approve") {
          const approval = await readOwnApproval(
            store,
            principal.id,
            (JSON.parse(replay.refs_json) as string[])
              .find((r) => r.startsWith("approval:"))
              ?.slice(9) ?? "",
          );
          if (!approval) throw new HttpError(404, "approval_not_found");
          result = { approval, plan };
        } else {
          const receipt = await getReceipt(
            store,
            principal.id,
            "operationId" in payload ? payload.operationId : "",
          );
          if (!receipt.ok) throw new HttpError(statusForCommandError(receipt.error), receipt.error);
          result = { receipt: receipt.receipt, replayed: true };
        }
        return {
          status: 200,
          body: result,
          auditOutcome: {
            result: "replayed",
            targetRef: replay.target_ref,
            refs: JSON.parse(replay.refs_json) as string[],
          },
        };
      }
    }
    // A confirm's confirmation is checked first, as the Processor's
    // delegated route requires it before `approve` or `commit` runs.
    if (step === "confirm")
      await confirmDelegatedOperation(store, audit, principal, cap, intent, confirmationDigest!);
    // The pre-check is `approve`'s or `commit`'s own, in packages/application
    // (ADR 0081): the same code, refs and order as the page's path. Then the
    // confirmation page's simulation gate, whose report is the preview.
    const now = new Date().toISOString();
    const check =
      "approvalId" in payload
        ? await previewCommit(store, plan, {
            operationId: payload.operationId,
            principal: principal.id,
            approvalId: payload.approvalId,
            now,
            ...(revertsAuditId
              ? { reversal: { subject: principal.delegator, revertsAuditId } }
              : {}),
          })
        : await previewApproval(store, plan, { planDigest: payload.planDigest, now });
    if (step === "prepare") {
      if (!check.ok) return refusal(check);
      // A completed operation answers with its receipt, as `commit` does.
      if (check.replay)
        return {
          status: 200,
          body: { receipt: check.replay, replayed: true },
          auditOutcome: {
            result: "replayed",
            targetRef: `plan:${plan.planId}`,
            refs: [`operation:${check.replay.operationId}`],
          },
        };
      const prepared = await prepareDelegatedOperation(
        store,
        audit,
        principal,
        cap,
        intent,
        undefined,
      );
      return {
        status: 200,
        body: { ...prepared, preview: { ...prepared.preview, report: check.report } },
      };
    }
    // A refusal `approve` or `commit` gives itself is left to them, so the
    // answer, and what they record (a moved plan marked stale), is the
    // Processor's. Only the simulation gate's own refusal is answered here.
    if (!check.ok && check.source === "simulation") return refusal(check);
    let response: Response, text: string;
    try {
      response = await env.PIPELINE.fetch(
        new Request(
          `https://observation-pipeline.internal/command/v1/${name.slice("kogane_command_".length)}`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-kogane-verified-actor": principal.id,
              "x-kogane-actor-kind": "delegated",
              ...audit.envelopeHeaders(),
            },
            body: JSON.stringify(payload),
          },
        ),
      );
      text = await response.text();
    } catch {
      throw new UpstreamLost(500, "internal_error");
    }
    let result: unknown;
    try {
      result = JSON.parse(text);
    } catch {
      throw new UpstreamLost(500, "internal_error");
    }
    return {
      status: response.status,
      body: result,
      auditOutcome: upstreamOutcome(response.status, response.headers, text, {
        result: "replayed",
        targetRef: `plan:${plan.planId}`,
      }),
    };
  } catch (error) {
    if (error instanceof DelegatedOperationError)
      return {
        status: error.code === "delegation_budget_exceeded" ? 429 : 403,
        body: { error: error.code },
      };
    if (error instanceof HttpError && !(error instanceof UpstreamLost))
      return { status: error.status, body: { error: error.code } };
    throw error;
  }
}
