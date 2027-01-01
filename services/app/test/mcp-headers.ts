// What a client of the stateless 2026-07-28 revision sends on every POST to
// `/mcp` (Streamable HTTP, "Sending Messages"): the revision and its own
// identity in the message's `_meta`, and the revision, the method and the
// called name in the headers. The SDK serving the endpoint refuses a POST
// whose headers and body disagree.
export const MCP_REVISION = "2026-07-28";

/** One JSON-RPC message, as a test writes it: without the client's `_meta`. */
export type McpMessage = Record<string, unknown>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The headers of a POST that carries `message`; only the fixed ones without a message. */
export function mcpHeaders(message?: unknown): Record<string, string> {
  const { method, params } = isRecord(message) ? message : {};
  return {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    "mcp-protocol-version": MCP_REVISION,
    ...(typeof method === "string" ? { "mcp-method": method } : {}),
    ...(isRecord(params) && typeof params["name"] === "string"
      ? { "mcp-name": params["name"] }
      : {}),
  };
}

/** The body of a POST that carries `message`: a request gets the client's `_meta`. */
export function mcpBody(message: unknown): string {
  if (!isRecord(message) || message["id"] === undefined) return JSON.stringify(message);
  return JSON.stringify({
    ...message,
    params: {
      ...(message["params"] as Record<string, unknown> | undefined),
      _meta: {
        "io.modelcontextprotocol/protocolVersion": MCP_REVISION,
        "io.modelcontextprotocol/clientInfo": { name: "synthetic-client", version: "0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  });
}

/** A POST of `message`, with the headers Access or a caller adds. */
export function mcpPost(message: McpMessage, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { ...mcpHeaders(message), ...headers },
    body: mcpBody(message),
  };
}
