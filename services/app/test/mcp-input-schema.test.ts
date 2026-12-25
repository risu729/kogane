// The published input schema of an MCP tool is one closed object at its root
// (issue #1078), while the Zod schema keeps validating the exact shape.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { mcpInputSchema } from "../src/mcp-input-schema";
import { projectionSchema } from "../src/ops-api";

const source = z.string().regex(/^[a-z0-9-]{1,100}$/u);
const itemId = z.int().min(1).max(Number.MAX_SAFE_INTEGER);
const idempotencyKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u);
/** One tool with two argument shapes, told apart by `decision`. */
const decisionSchema = z.discriminatedUnion("decision", [
  z.strictObject({
    decision: z.literal("reject"),
    source,
    itemId,
    step: z.literal("apply"),
    idempotencyKey,
  }),
  z.strictObject({
    decision: z.literal("accept"),
    source,
    itemId,
    baseRevision: z.int().min(0),
    step: z.enum(["prepare", "confirm"]),
    idempotencyKey,
    confirmationDigest: z
      .string()
      .regex(/^cfm_[0-9a-f]{64}$/u)
      .optional(),
  }),
]);

describe("mcpInputSchema", () => {
  it("publishes an object schema as it is, without the meta key", () => {
    expect(mcpInputSchema(z.strictObject({ source: z.string().optional() }))).toEqual({
      type: "object",
      properties: { source: { type: "string" } },
      additionalProperties: false,
    });
  });

  it("publishes a discriminated union as one closed object", () => {
    const published = mcpInputSchema(decisionSchema);
    expect(Object.keys(published)).toEqual([
      "type",
      "properties",
      "required",
      "additionalProperties",
    ]);
    expect(published).toEqual({
      type: "object",
      properties: {
        decision: { type: "string", enum: ["reject", "accept"] },
        source: { type: "string", pattern: "^[a-z0-9-]{1,100}$" },
        itemId: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        step: {
          type: "string",
          enum: ["apply", "prepare", "confirm"],
          description:
            'With decision "reject": "apply". With decision "accept": "prepare" or "confirm".',
        },
        idempotencyKey: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$" },
        baseRevision: {
          type: "integer",
          minimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
          description: 'Required with decision "accept"; not allowed otherwise.',
        },
        confirmationDigest: {
          type: "string",
          pattern: "^cfm_[0-9a-f]{64}$",
          description: 'Only with decision "accept".',
        },
      },
      required: ["decision", "source", "itemId", "step", "idempotencyKey"],
      additionalProperties: false,
    });
  });

  it("leaves the exact shapes to the Zod schema", () => {
    const base = { source: "synthetic-source", itemId: 1, idempotencyKey: "k-1" };
    // Each of these fits the flat published schema; only one shape is valid.
    expect(decisionSchema.safeParse({ ...base, decision: "reject", step: "apply" }).success).toBe(
      true,
    );
    expect(decisionSchema.safeParse({ ...base, decision: "reject", step: "prepare" }).success).toBe(
      false,
    );
    expect(decisionSchema.safeParse({ ...base, decision: "accept", step: "prepare" }).success).toBe(
      false,
    );
    expect(
      decisionSchema.safeParse({
        ...base,
        decision: "reject",
        step: "apply",
        baseRevision: 0,
      }).success,
    ).toBe(false);
  });

  it("refuses a pattern with a Unicode property escape", () => {
    expect(() => mcpInputSchema(z.strictObject({ a: z.string().regex(/^[^\p{Cc}]+$/u) }))).toThrow(
      /must not use/u,
    );
  });

  it("keeps the projection reason free of every Cc control character", () => {
    const published = JSON.stringify(mcpInputSchema(projectionSchema));
    expect(published).not.toMatch(/\\\\p\{/u);
    const reason = (value: string) =>
      projectionSchema.safeParse({ reason: value, idempotencyKey: "k-1" }).success;
    expect(reason("rebuild after parser fix")).toBe(true);
    for (const code of [0x00, 0x09, 0x0a, 0x1f, 0x7f, 0x85, 0x9f])
      expect(reason(`a${String.fromCharCode(code)}b`), code.toString(16)).toBe(false);
    expect(reason("a\u00a0b")).toBe(true);
  });

  it("refuses a schema that is not an object or a discriminated union of objects", () => {
    expect(() => mcpInputSchema(z.string())).toThrow(/one object at its root/u);
    expect(() =>
      mcpInputSchema(
        z.union([z.strictObject({ a: z.string() }), z.strictObject({ b: z.string() })]),
      ),
    ).toThrow();
    expect(() =>
      mcpInputSchema(z.union([z.object({ a: z.literal("x") }), z.object({ a: z.literal("y") })])),
    ).toThrow(/one object at its root/u);
  });
});
