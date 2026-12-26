// The operations API as MCP tools (unified plan 02 §4, U06).
//
// Seven tools, one per route, and not one line of semantics of its own: each
// tool validates with the *same* Zod schema its HTTP route uses and calls the
// same application service with the same verified principal, so the two
// transports write one operation record for one request (G3-05). The tool
// list is published only while `OPS_API_ENABLED` is on, exactly like the
// routes: a client is never shown a tool this deployment refuses.
//
// Every input schema is generated from the Zod schema, so a widening of the
// wire contract cannot leave the published schema behind. They are closed
// objects of bounded identifier patterns: no URL, no host, no bucket key, no
// table name, no ordering, no SQL (G3-13).
import {
  type OperationCall,
  type DelegatedPrincipal,
  type DelegationCapability,
  type DelegationResolution,
  d1CommandStore,
  bindDelegatedWrite,
  delegatedCan,
  DelegatedOperationError,
  delegatedBatchFailure,
  executionFor,
  sessionRefreshPolicy,
  prepareDelegatedOperation,
  confirmDelegatedOperation,
  replayDelegatedConfirmation,
  previewProviderOperation,
  operationIdFor,
  operationSource,
  SESSION_REFRESH_MODES,
  statusForCommandError,
} from "../../../packages/application/src/index";

import { z } from "zod";
import type { ToolResult } from "./agent-service";
import type { AgentCaller } from "./auth";
import { HttpError } from "./http";
import {
  collectionSchema,
  importSchema,
  operationIdSchema,
  operationListQuery,
  operationListSchema,
  opsContext,
  opsReadStore,
  opsServices,
  parseRequest,
  projectionSchema,
  replaySchema,
  sessionRefreshSchema,
  type OpsContext,
} from "./ops-api";
import { mcpInputSchema } from "./mcp-input-schema";

export const OPS_TOOL_NAMES = [
  "kogane.ops.collection.request",
  "kogane.ops.import.request",
  "kogane.ops.replay.request",
  "kogane.ops.projection.request",
  "kogane.ops.session.refresh",
  "kogane.ops.operation.get",
  "kogane.ops.operation.list",
] as const;
export type OpsToolName = (typeof OPS_TOOL_NAMES)[number];

export function isOpsToolName(value: string): value is OpsToolName {
  return (OPS_TOOL_NAMES as readonly string[]).includes(value);
}

/**
 * A request tool accepts work; it is not read-only, it destroys nothing, and
 * re-sending the same request under the same key is the same operation rather
 * than a second one — which is what `idempotentHint` states. The tool itself
 * touches only this store: the provider session, the parse and the rebuild
 * happen later, in the collector and the Processor.
 */
const REQUEST_HINTS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
const READ_HINTS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

export const OPS_MCP_TOOLS = [
  {
    name: "kogane.ops.collection.request",
    title: "Request collection of a declared source",
    description:
      "Record a request to collect a declared source over a date window. Accepted means the request is stored, not that a provider was contacted; the collector runs it later. A source with several accounts has one job for each: name the job (its id in kogane.schedules.read) in `job`, or the request is refused as target_ambiguous. Before requesting, read the source's past history: its collection quality (kogane.collection-quality.read with the source), its schedule, next alarm, recent occurrences and held execution leases (kogane.schedules.read), its maintenance windows (kogane.schedules.maintenance.read), and earlier requests (kogane.ops.operation.list with kind collection, whose summaries name the source and status, then kogane.ops.operation.get for one; both read every principal's requests). Do not request while the source's alarm is due, its maintenance window is on, a lease is held or an earlier request has not finished, and when its latest runs failed, find the cause before requesting again.",
    inputSchema: mcpInputSchema(collectionSchema),
    annotations: REQUEST_HINTS,
  },
  {
    name: "kogane.ops.import.request",
    title: "Request re-registration of a persisted run",
    description:
      "Record a request to re-register an already persisted run of a declared source. Names a run identifier, never a storage key; it re-reads what is stored and never re-collects from the provider.",
    inputSchema: mcpInputSchema(importSchema),
    annotations: REQUEST_HINTS,
  },
  {
    name: "kogane.ops.replay.request",
    title: "Request a replay at a fixed parser release",
    description:
      "Record a replay plan for a scope at one registered parser release. The evidence in range is fixed when the plan is stored, so evidence collected afterwards is not pulled into this replay. Its results are published as an ordinary parse publishes them, replacing older parser versions; a release that is not deployed is refused. Evidence already parsed at that version is not parsed again.",
    inputSchema: mcpInputSchema(replaySchema),
    annotations: REQUEST_HINTS,
  },
  {
    name: "kogane.ops.projection.request",
    title: "Request a read-model rebuild",
    description:
      "Record a request to rebuild the read model from valid inputs. A rebuild creates a new snapshot; it never deletes a database, a bucket or stored evidence.",
    inputSchema: mcpInputSchema(projectionSchema),
    annotations: REQUEST_HINTS,
  },
  {
    name: "kogane.ops.session.refresh",
    title: "Request a session refresh for one source",
    description:
      "Ask the party that holds a source's credentials to renew its session. Never returns or accepts a credential. When the source policy needs a person the operation is stored as waiting_for_human. For an unattended source, the collector renews the session itself and may log in once: SBI VC runs its keepalive and, if that fails, one passkey login, at most one forced login per hour whoever asks.",
    inputSchema: mcpInputSchema(sessionRefreshSchema),
    annotations: REQUEST_HINTS,
  },
  {
    name: "kogane.ops.operation.get",
    title: "Read the progress of one accepted operation",
    description:
      "Report the stored stage progress and failure code of one accepted operation, whichever principal requested it (the operator in the browser or any MCP client). Stages nobody has reported are pending: enqueued work is never reported as done.",
    inputSchema: mcpInputSchema(operationIdSchema),
    annotations: READ_HINTS,
  },
  {
    name: "kogane.ops.operation.list",
    title: "List accepted operations",
    description:
      "List one page of every accepted operation, whichever principal requested it (the operator in the browser or any MCP client), newest first, as summaries without stages or execution (ADR 0086). Filter by kind or status; merge `next.arguments` into the same call for the next page until `next` is null (ADR 0128; `paging` says how the page ended, `nextCursor` is deprecated, a cursor naming no operation is 400 invalid_cursor). Each summary's status is the one kogane.ops.operation.get answers (a running collection, import or replay whose projected stage the READ projection covers reads completed); storedStatus is the stored status, and the status filter matches storedStatus, as each page's statusFilterMatches says, so a status=running page can hold rows whose status is completed. Follow one with kogane.ops.operation.get.",
    inputSchema: mcpInputSchema(operationListSchema),
    annotations: READ_HINTS,
  },
] as const;

/**
 * Runs one operations tool. Errors become a result rather than an exception,
 * carrying the same safe code and safe refs the HTTP route would answer with;
 * nothing else of the failure crosses the boundary (G3-08).
 */
export async function callOpsTool(
  name: OpsToolName,
  body: unknown,
  env: Env,
  /** The caller the boundary proved (`src/auth.ts`); never a body or header claim. */
  caller: AgentCaller,
  /** The tool call's audit record (ADR 0064); an accepted request's joins its batch. */
  audit?: OperationCall,
): Promise<ToolResult> {
  // An MCP client is agent-only (ADR 0047): it is refused here, from the
  // caller object, before any grader could look at a subject.
  if (caller.kind === "mcp-client")
    return { status: 403, body: { error: "delegation_not_configured" } };
  try {
    const context = opsContext(env, caller.principal, audit);
    const argument: unknown = body ?? {};
    switch (name) {
      case "kogane.ops.collection.request":
        return await opsServices.collection(context, parseRequest(collectionSchema, argument));
      case "kogane.ops.import.request":
        return await opsServices.import(context, parseRequest(importSchema, argument));
      case "kogane.ops.replay.request":
        return await opsServices.replay(context, parseRequest(replaySchema, argument));
      case "kogane.ops.projection.request":
        return await opsServices.projection(context, parseRequest(projectionSchema, argument));
      case "kogane.ops.session.refresh":
        return await opsServices.sessionRefresh(
          context,
          parseRequest(sessionRefreshSchema, argument),
        );
      case "kogane.ops.operation.get":
        return await opsServices.operation(
          context,
          parseRequest(operationIdSchema, argument).operationId,
        );
      case "kogane.ops.operation.list":
        return await opsServices.list(
          context,
          operationListQuery(parseRequest(operationListSchema, argument)),
        );
    }
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return {
      status: error.status,
      body: {
        error: error.code,
        ...(error.refs.length > 0 ? { refs: error.refs } : {}),
      },
    };
  }
}

const DELEGATED_OPS_CAPABILITIES: Readonly<Record<OpsToolName, DelegationCapability>> = {
  "kogane.ops.collection.request": "operations.collection.request",
  "kogane.ops.import.request": "operations.import.request",
  "kogane.ops.replay.request": "operations.replay.request",
  "kogane.ops.projection.request": "operations.projection.request",
  "kogane.ops.session.refresh": "operations.session.refresh",
  "kogane.ops.operation.get": "operations.read",
  "kogane.ops.operation.list": "operations.read",
};
export const EXECUTABLE_OPS_CAPABILITIES = [
  "operations.import.request",
  "operations.replay.request",
  "operations.projection.request",
  "operations.read",
  "operations.collection.request",
  "operations.session.refresh",
] as const satisfies readonly DelegationCapability[];

const R2_CONTROLS = {
  step: z.enum(["prepare", "confirm"]),
  confirmationDigest: z
    .string()
    .regex(/^cfm_[0-9a-f]{64}$/u)
    .optional(),
};
const delegatedCollectionSchema = collectionSchema.extend({
  ...R2_CONTROLS,
  idempotencyKey: collectionSchema.shape.idempotencyKey.unwrap(),
});
const delegatedSessionSchema = sessionRefreshSchema.extend({
  ...R2_CONTROLS,
  idempotencyKey: sessionRefreshSchema.shape.idempotencyKey.unwrap(),
});
export function delegatedOpsTools(resolution: DelegationResolution) {
  return resolution.ok
    ? OPS_MCP_TOOLS.filter(
        (tool) =>
          resolution.principal.capabilities.includes(DELEGATED_OPS_CAPABILITIES[tool.name]) &&
          (EXECUTABLE_OPS_CAPABILITIES as readonly string[]).includes(
            DELEGATED_OPS_CAPABILITIES[tool.name],
          ),
      ).map((tool) =>
        tool.name === "kogane.ops.collection.request"
          ? {
              ...tool,
              inputSchema: mcpInputSchema(delegatedCollectionSchema),
              description:
                tool.description +
                " Requires prepare then exact confirmation; external collection cannot be undone.",
            }
          : tool.name === "kogane.ops.session.refresh"
            ? {
                ...tool,
                inputSchema: mcpInputSchema(delegatedSessionSchema),
                description:
                  tool.description +
                  " Requires prepare then exact confirmation; human session policy and MFA boundary remain unchanged.",
              }
            : tool,
      )
    : [];
}

function delegatedContext(
  env: Env,
  principal: DelegatedPrincipal,
  audit: OperationCall,
): OpsContext {
  return {
    store: d1CommandStore(env.DB),
    readStore: opsReadStore(env),
    principal: {
      id: principal.id,
      kind: "delegated",
      verification: "server",
      capabilities: ["interpretation.accept"],
    },
    audit,
    now: new Date().toISOString().replace(/\.\d{3}Z$/u, "Z"),
    nowMs: Date.now(),
    policy: sessionRefreshPolicy(env.SESSION_REFRESH_POLICY),
  };
}
function sourceAllowed(principal: DelegatedPrincipal, source: string): boolean {
  return principal.scopes.sources === "*" || principal.scopes.sources.includes(source);
}

/** Transport only: shared schemas, registry checks, requests and receipts remain the existing services'. */
export async function callDelegatedOpsTool(
  name: OpsToolName,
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
  const principal = resolution.principal;
  const context = delegatedContext(env, principal, audit);
  try {
    audit.delegate(principal, executionFor(principal));
    delegatedCan(principal, DELEGATED_OPS_CAPABILITIES[name]);
    if (
      !(EXECUTABLE_OPS_CAPABILITIES as readonly string[]).includes(DELEGATED_OPS_CAPABILITIES[name])
    )
      throw new DelegatedOperationError("operation_not_delegable");
    if (name === "kogane.ops.collection.request" || name === "kogane.ops.session.refresh") {
      const parsed = parseRequest<
        z.infer<typeof delegatedCollectionSchema> | z.infer<typeof delegatedSessionSchema>
      >(
        name === "kogane.ops.collection.request"
          ? delegatedCollectionSchema
          : delegatedSessionSchema,
        body ?? {},
      );
      if (!sourceAllowed(principal, parsed.source))
        throw new HttpError(400, "target_missing", ["source"]);
      const { step, confirmationDigest, ...request } = parsed;
      if (step === "prepare" && confirmationDigest) throw new HttpError(400, "invalid_request");
      const kind = name === "kogane.ops.collection.request" ? "collection" : "session-refresh";
      if (step === "confirm") {
        if (!confirmationDigest) throw new DelegatedOperationError("confirmation_required");
        const operationId = await operationIdFor(kind, principal.id, request.idempotencyKey);
        // A completed retry reads its immutable acceptance before mutable source
        // activation or policy checks. The stored prepare already binds the old
        // policy: try only the shared closed modes, never a client-selected one.
        // This does not relax a fresh confirm's current policy validation below.
        const policies = kind === "collection" ? [null] : SESSION_REFRESH_MODES;
        for (let index = 0; index < policies.length; index++) {
          const intent = {
            idempotencyKey: request.idempotencyKey,
            payload: { request, policy: policies[index] },
            targetRef: operationId,
            scope: { namespace: "core-source" as const, source: request.source },
          };
          let replay;
          try {
            replay = await replayDelegatedConfirmation(
              context.store,
              audit,
              principal,
              DELEGATED_OPS_CAPABILITIES[name],
              intent,
              confirmationDigest,
            );
          } catch (error) {
            if (
              error instanceof DelegatedOperationError &&
              error.code === "idempotency_conflict" &&
              index + 1 < policies.length
            )
              continue;
            throw error;
          }
          // No completed effect: the current source and policy remain required.
          if (!replay) break;
          const receipt = await opsServices.operation(context, operationId);
          return {
            status: 202,
            body: {
              operationId,
              status: (receipt.body as { status: string }).status,
            },
            auditOutcome: { result: "replayed", targetRef: operationId, scope: intent.scope },
          };
        }
      }
      const preview = await previewProviderOperation({ ...context, request }, kind, context.policy);
      if (!preview.ok)
        throw new HttpError(
          statusForCommandError(preview.error),
          preview.error,
          preview.refs ?? [],
        );
      // Bind the current server-selected session policy as well as the wire request.
      const intent = {
        idempotencyKey: request.idempotencyKey,
        payload: { request, policy: preview.policy },
        targetRef: preview.operationId,
        scope: { namespace: "core-source" as const, source: request.source },
      };
      if (step === "prepare") {
        const prepared = await prepareDelegatedOperation(
          context.store,
          audit,
          principal,
          DELEGATED_OPS_CAPABILITIES[name],
          intent,
          undefined,
        );
        return {
          status: 200,
          body: {
            ...prepared,
            preview: {
              ...prepared.preview,
              status: preview.status,
              policy: preview.policy,
              externalEffect: true,
              revertAvailable: false,
            },
          },
        };
      }
      await confirmDelegatedOperation(
        context.store,
        audit,
        principal,
        DELEGATED_OPS_CAPABILITIES[name],
        intent,
        confirmationDigest!,
      );
      return await (name === "kogane.ops.collection.request"
        ? opsServices.collection(context, request as z.infer<typeof collectionSchema>)
        : opsServices.sessionRefresh(context, request));
    }
    if (name === "kogane.ops.operation.get") {
      const input = parseRequest(operationIdSchema, body ?? {});
      // Reads are whole-store (ADR 0086, owner 2026-11-08 04:21 UTC): the row
      // may be any principal's. Its source is resolved first so that a
      // principal scoped to fewer sources is refused one outside its scope;
      // denied and absent are identical.
      const target = await operationSource(context.store, input.operationId);
      if (
        !target ||
        (target.sourceId === null
          ? principal.scopes.sources !== "*" || principal.scopes.accounts !== "*"
          : !sourceAllowed(principal, target.sourceId))
      )
        throw new HttpError(400, "target_missing");
      return await opsServices.operation(context, input.operationId);
    }
    if (name === "kogane.ops.operation.list") {
      const input = parseRequest(operationListSchema, body ?? {});
      // The page is every principal's requests, of any source; a principal
      // scoped to fewer sources or accounts would be shown rows outside its
      // scope, so it is refused like a read it may not make (ADR 0086).
      if (principal.scopes.sources !== "*" || principal.scopes.accounts !== "*")
        throw new HttpError(400, "target_missing");
      return await opsServices.list(context, operationListQuery(input));
    }
    if (name === "kogane.ops.import.request") {
      const input = parseRequest(importSchema, body ?? {});
      if (!sourceAllowed(principal, input.source))
        throw new HttpError(400, "target_missing", ["source"]);
      await bindDelegatedWrite(context.store, audit, principal, {
        capability: "operations.import.request",
        idempotencyKey: input.idempotencyKey,
        payload: input,
      });
      return await opsServices.import(context, input);
    }
    if (name === "kogane.ops.replay.request") {
      const input = parseRequest(replaySchema, body ?? {});
      if (!sourceAllowed(principal, input.scope.source))
        throw new HttpError(400, "target_missing", ["scope.source"]);
      await bindDelegatedWrite(context.store, audit, principal, {
        capability: "operations.replay.request",
        idempotencyKey: input.idempotencyKey,
        payload: input,
      });
      return await opsServices.replay(context, input);
    }
    const input = parseRequest(projectionSchema, body ?? {});
    if (principal.scopes.sources !== "*" || principal.scopes.accounts !== "*")
      throw new HttpError(400, "target_missing");
    await bindDelegatedWrite(context.store, audit, principal, {
      capability: "operations.projection.request",
      idempotencyKey: input.idempotencyKey,
      payload: input,
    });
    return await opsServices.projection(context, input);
  } catch (error) {
    const guard =
      error instanceof DelegatedOperationError || error instanceof HttpError
        ? null
        : await delegatedBatchFailure(context.store, audit);
    const failure = guard ?? error;
    if (failure instanceof DelegatedOperationError)
      return {
        status:
          failure.code === "delegation_budget_exceeded"
            ? 429
            : [
                  "idempotency_conflict",
                  "confirmation_used",
                  "confirmation_expired",
                  "revision_conflict",
                ].includes(failure.code)
              ? 409
              : 403,
        body: { error: failure.code },
      };
    if (failure instanceof HttpError)
      return {
        status: failure.status,
        body: { error: failure.code, ...(failure.refs.length ? { refs: failure.refs } : {}) },
      };
    throw failure;
  }
}
