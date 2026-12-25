import { MAX_STATEMENT_BYTES, type StatementArchive } from "./statements";
import { parseCollectionOutput, type CollectionOutput } from "./worker-policy";

/**
 * Asks the container for one run. During a release the Worker can meet the
 * container before this one, which refuses a request with an `archive` before it
 * starts a browser; such a run goes on without the eStatements.
 */
export async function requestCollection(
  send: (body: object) => Promise<Response>,
  body: object,
  archive: StatementArchive,
  step: (read: () => Promise<CollectionOutput>) => Promise<CollectionOutput>,
): Promise<CollectionOutput> {
  const ask = async (request: object) => {
    const response = await send(request);
    const output = await step(async () => parseCollectionOutput(await readBoundedJson(response)));
    if (!response.ok && output.status === "success") throw new Error("container-failed");
    return output;
  };
  const output = await ask({ ...body, archive });
  return output.status === "failed" && output.reason === "invalid-request" ? ask(body) : output;
}

async function readBoundedJson(response: Response): Promise<unknown> {
  // The snapshot, and the statement files in base64.
  const maximumBytes = 2 * 1024 * 1024 + 1.4 * MAX_STATEMENT_BYTES;
  if (!response.body) throw new Error("invalid-snapshot");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximumBytes) {
        await reader.cancel();
        throw new Error("invalid-snapshot");
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}
