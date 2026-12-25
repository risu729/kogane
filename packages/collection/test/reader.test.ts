import { describe, expect, test } from "bun:test";
import { sha256Hex } from "../src/digest";
import { objectKey, terminalKey } from "../src/keys";
import {
  listTerminals,
  readTerminal,
  readTerminalPage,
  verifyReferencedObjects,
} from "../src/reader";
import { persistRun, planManifest } from "../src/writer";
import { bytesOf, FakeR2Bucket } from "./fake-bucket";
import { SYNTHETIC_SOURCE, syntheticArtifact, syntheticPlan } from "./plan-fixtures";

async function persist(bucket: FakeR2Bucket, runId: string): Promise<void> {
  const result = await persistRun(
    bucket,
    await syntheticPlan({
      run: { runId },
      artifacts: [await syntheticArtifact("balance.json", `{"run":"${runId}"}`)],
    }),
  );
  expect(result.outcome).toBe("persisted");
}

describe("terminal scan", () => {
  // G1-12: a run whose terminal is confirmed after a newer run's terminal
  // still has to be found. The scan walks the whole prefix, so an older run id
  // written later is returned like any other.
  test("G1-12 a late terminal for an older run is still found by the bounded scan", async () => {
    const bucket = new FakeR2Bucket();
    await persist(bucket, "2026-09-02T00-00-00-000Z");
    const newestSeen = terminalKey(SYNTHETIC_SOURCE, "2026-09-02T00-00-00-000Z");
    // The older run finishes afterwards and sorts before the key a
    // lexicographic watermark would have stopped at.
    await persist(bucket, "2026-09-01T00-00-00-000Z");

    const page = await listTerminals(bucket, { source: SYNTHETIC_SOURCE });
    expect(page.terminals.map((ref) => ref.runId)).toEqual([
      "2026-09-01T00-00-00-000Z",
      "2026-09-02T00-00-00-000Z",
    ]);
    expect(page.truncated).toBe(false);
    expect(page.cursor).toBeNull();
    // A watermark scan keyed on the newest key already seen would miss it.
    const missedByWatermark = page.terminals.filter((ref) => ref.key > newestSeen);
    expect(missedByWatermark).toHaveLength(0);
    expect(page.terminals.some((ref) => ref.key < newestSeen)).toBe(true);
  });

  test("the scan is paged by cursor and covers every source when none is named", async () => {
    const bucket = new FakeR2Bucket();
    for (const runId of ["run-a", "run-b", "run-c"]) await persist(bucket, runId);
    const first = await listTerminals(bucket, { limit: 2 });
    expect(first.truncated).toBe(true);
    expect(first.cursor).not.toBeNull();
    const seen = [...first.terminals.map((ref) => ref.runId)];
    let cursor = first.cursor;
    let pages = 1;
    while (cursor !== null && pages < 10) {
      const next = await listTerminals(bucket, { limit: 2, cursor });
      seen.push(...next.terminals.map((ref) => ref.runId));
      cursor = next.cursor;
      pages += 1;
    }
    expect(seen.sort()).toEqual(["run-a", "run-b", "run-c"]);
    // Content objects live outside `runs/`, so the scan never lists them.
    expect(first.skipped).toBe(0);
  });

  // G1-13: one corrupt terminal blocks its own run and nothing else.
  test("G1-13 a corrupt terminal is reported blocked and the scan continues", async () => {
    const bucket = new FakeR2Bucket();
    await persist(bucket, "run-a");
    await persist(bucket, "run-c");
    await bucket.seed(
      terminalKey(SYNTHETIC_SOURCE, "run-b"),
      bytesOf('{"manifestVersion":"terminal-v1"}'),
      {
        contentType: "application/json",
      },
    );

    const page = await readTerminalPage(bucket, { source: SYNTHETIC_SOURCE });
    expect(page.entries.map((entry) => [entry.ref.runId, entry.result.outcome])).toEqual([
      ["run-a", "found"],
      ["run-b", "blocked"],
      ["run-c", "found"],
    ]);
    expect(page.blocked.map((ref) => ref.runId)).toEqual(["run-b"]);
    const blocked = page.entries[1]!.result;
    expect(blocked.outcome).toBe("blocked");
    if (blocked.outcome !== "blocked") throw new Error("unreachable");
    expect(blocked.reasonCode).toBe("invalid_persistence_complete");
  });

  test("a terminal stored under the wrong run key is blocked, not trusted", async () => {
    const bucket = new FakeR2Bucket();
    await persist(bucket, "run-a");
    const stored = await bucket.get(terminalKey(SYNTHETIC_SOURCE, "run-a"));
    const bytes = new Uint8Array(await stored!.arrayBuffer());
    await bucket.seed(terminalKey(SYNTHETIC_SOURCE, "run-elsewhere"), bytes, {
      contentType: "application/json",
    });
    const read = await readTerminal(bucket, SYNTHETIC_SOURCE, "run-elsewhere");
    expect(read.outcome).toBe("blocked");
    if (read.outcome !== "blocked") throw new Error("unreachable");
    expect(read.reasonCode).toBe("terminal_identity_mismatch");
  });

  test("a missing run reads as missing rather than throwing", async () => {
    const bucket = new FakeR2Bucket();
    expect(await readTerminal(bucket, SYNTHETIC_SOURCE, "never-ran")).toEqual({
      outcome: "missing",
      key: terminalKey(SYNTHETIC_SOURCE, "never-ran"),
    });
  });
});

describe("verifyReferencedObjects", () => {
  // G1-14: a referenced object that is missing or has the wrong size is
  // reported with a code; the run is not "ok" and must not be registered.
  test("G1-14 missing and size-mismatched objects are reported with codes", async () => {
    const bucket = new FakeR2Bucket();
    const present = await syntheticArtifact("present.json", '{"a":1}');
    const removed = await syntheticArtifact("removed.json", '{"b":2}');
    const truncated = await syntheticArtifact("truncated.json", '{"c":3}');
    const plan = await syntheticPlan({ artifacts: [present, removed, truncated] });
    expect((await persistRun(bucket, plan)).outcome).toBe("persisted");

    bucket.entries.delete(objectKey(removed.sha256));
    const shortened = bucket.entries.get(objectKey(truncated.sha256))!;
    shortened.bytes = shortened.bytes.slice(0, 3);
    const manifest = planManifest(plan);
    const result = await verifyReferencedObjects(bucket, manifest);
    expect(result.outcome).toBe("blocked");
    expect(result.checked).toBe(3);
    expect(result.problems).toEqual([
      {
        artifactKey: "removed.json",
        key: objectKey(removed.sha256),
        reasonCode: "object_missing",
        expectedSha256: removed.sha256,
        expectedByteSize: removed.byteSize,
        observedByteSize: null,
      },
      {
        artifactKey: "truncated.json",
        key: objectKey(truncated.sha256),
        reasonCode: "object_size_mismatch",
        expectedSha256: truncated.sha256,
        expectedByteSize: truncated.byteSize,
        observedByteSize: 3,
      },
    ]);
    // The intact object is not reported, and the problem list stops nothing else.
    expect(result.problems.some((problem) => problem.artifactKey === "present.json")).toBe(false);
  });

  test("falls back to streaming the body when metadata cannot prove the digest", async () => {
    const bucket = new FakeR2Bucket();
    const artifact = await syntheticArtifact("opaque.json", '{"a":1}');
    const plan = await syntheticPlan({ artifacts: [artifact] });
    const manifest = planManifest(plan);
    // An object stored without the digest metadata and without a native
    // checksum, as a multipart write from an older writer would be.
    bucket.entries.set(objectKey(artifact.sha256), {
      bytes: bytesOf('{"a":1}'),
      etag: "etag-seed",
      uploaded: new Date(1_700_000_000_000),
      contentType: "application/octet-stream",
      customMetadata: undefined,
      nativeSha256: null,
    });

    const withoutStreaming = await verifyReferencedObjects(bucket, manifest);
    expect(withoutStreaming.problems[0]?.reasonCode).toBe("object_digest_unverifiable");
    const withStreaming = await verifyReferencedObjects(bucket, manifest, { streamHash: true });
    expect(withStreaming).toEqual({ outcome: "ok", checked: 1, problems: [] });
  });

  test("streamHash accepts exactly the digest the buffered sha256Hex gives, at any size", async () => {
    // The digest the option compares is the one the buffered read computed
    // before it streamed: `sha256Hex` of the whole body. Sizes straddle the
    // fake body's 4 KiB chunk and SHA-256's 64-byte block.
    for (const length of [0, 1, 55, 64, 4095, 4096, 4097, 100_003]) {
      const bucket = new FakeR2Bucket();
      const bytes = Uint8Array.from({ length }, (_, at) => (at * 29 + length) & 0xff);
      const buffered = await sha256Hex(bytes);
      const artifact = await syntheticArtifact("opaque.bin", "", {
        sha256: buffered,
        byteSize: length,
      });
      bucket.entries.set(objectKey(buffered), {
        bytes,
        etag: `etag-${length}`,
        uploaded: new Date(1_700_000_000_000),
        contentType: "application/octet-stream",
        customMetadata: undefined,
        nativeSha256: null,
      });
      const manifest = planManifest(await syntheticPlan({ artifacts: [artifact] }));
      expect(await verifyReferencedObjects(bucket, manifest, { streamHash: true })).toEqual({
        outcome: "ok",
        checked: 1,
        problems: [],
      });
      // One flipped bit anywhere is a hash mismatch, as it was buffered.
      if (length > 0) {
        bytes[length - 1] = bytes[length - 1]! ^ 0x01;
        const flipped = await verifyReferencedObjects(bucket, manifest, { streamHash: true });
        expect(flipped.problems.map((problem) => problem.reasonCode)).toEqual([
          "object_hash_mismatch",
        ]);
      }
    }
  });
});

describe("verifyReferencedObjects with streamHash on a large object", () => {
  // Over the reader's 8 MiB terminal cap and the size a raw artifact can
  // reach: the body must be hashed as it streams, never read whole.
  const SIZE = 9 * 1024 * 1024 + 3;
  const CHUNK = 64 * 1024;
  const byteAt = (at: number): number => (at * 13 + 7) & 0xff;

  /**
   * An object R2 metadata cannot prove (no native checksum, no declared
   * digest), whose generated body yields `bodyLength` bytes and whose
   * `arrayBuffer()` throws, as a body larger than a Worker's memory would.
   */
  function largeObject(bodyLength: number, flipAt: number | null) {
    const reads = { chunks: 0, bytes: 0, buffered: 0 };
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bodyLength) {
          controller.close();
          return;
        }
        const end = Math.min(offset + CHUNK, bodyLength);
        const chunk = Uint8Array.from({ length: end - offset }, (_, at) => byteAt(offset + at));
        if (flipAt !== null && flipAt >= offset && flipAt < end) {
          chunk[flipAt - offset] = chunk[flipAt - offset]! ^ 0x80;
        }
        reads.chunks += 1;
        reads.bytes += chunk.byteLength;
        offset = end;
        controller.enqueue(chunk);
      },
    });
    const head = { size: SIZE, etag: "etag-large", checksums: {} };
    const object = {
      ...head,
      body,
      async arrayBuffer(): Promise<ArrayBuffer> {
        reads.buffered += 1;
        throw new Error("synthetic_body_exceeds_memory");
      },
    };
    return { reads, head, object };
  }

  async function verifyLarge(bodyLength: number, flipAt: number | null = null) {
    const whole = Uint8Array.from({ length: SIZE }, (_, at) => byteAt(at));
    const artifact = await syntheticArtifact("large.bin", "", {
      sha256: await sha256Hex(whole),
      byteSize: SIZE,
    });
    const manifest = planManifest(await syntheticPlan({ artifacts: [artifact] }));
    const key = objectKey(artifact.sha256);
    const { reads, head, object } = largeObject(bodyLength, flipAt);
    const bucket = new FakeR2Bucket();
    bucket.head = async (requested) => (requested === key ? { ...head, key } : null);
    bucket.get = async (requested) => (requested === key ? { ...object, key } : null);
    const result = await verifyReferencedObjects(bucket, manifest, { streamHash: true });
    return { result, reads };
  }

  test("hashes the body chunk by chunk and never calls arrayBuffer()", async () => {
    const { result, reads } = await verifyLarge(SIZE);
    expect(result).toEqual({ outcome: "ok", checked: 1, problems: [] });
    expect(reads).toEqual({ chunks: Math.ceil(SIZE / CHUNK), bytes: SIZE, buffered: 0 });
  });

  test("a streamed body of another length is object_size_mismatch", async () => {
    for (const length of [SIZE - 1, SIZE + 1]) {
      const { result, reads } = await verifyLarge(length);
      expect(result.problems.map((problem) => problem.reasonCode)).toEqual([
        "object_size_mismatch",
      ]);
      // The size R2 reported for the object, as before.
      expect(result.problems[0]?.observedByteSize).toBe(SIZE);
      expect(reads.buffered).toBe(0);
    }
  });

  test("a streamed body of the right length but other bytes is object_hash_mismatch", async () => {
    const { result, reads } = await verifyLarge(SIZE, 5 * 1024 * 1024 + 11);
    expect(result.problems.map((problem) => problem.reasonCode)).toEqual(["object_hash_mismatch"]);
    expect(reads).toMatchObject({ bytes: SIZE, buffered: 0 });
  });

  test("a body that fails mid-stream rejects with its error, as the buffered read did", async () => {
    // A read that fails partway is no verdict: no reason code is invented for
    // it, and the error reaches the caller, as `arrayBuffer()` rejecting did.
    const whole = Uint8Array.from({ length: SIZE }, (_, at) => byteAt(at));
    const artifact = await syntheticArtifact("large.bin", "", {
      sha256: await sha256Hex(whole),
      byteSize: SIZE,
    });
    const manifest = planManifest(await syntheticPlan({ artifacts: [artifact] }));
    const key = objectKey(artifact.sha256);
    const failure = new Error("synthetic_body_failed");
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 2) controller.error(failure);
        else controller.enqueue(whole.subarray((pulls - 1) * CHUNK, pulls * CHUNK));
      },
    });
    const head = { key, size: SIZE, etag: "etag-large", checksums: {} };
    const bucket = new FakeR2Bucket();
    bucket.head = async (requested) => (requested === key ? head : null);
    bucket.get = async (requested) =>
      requested === key
        ? {
            ...head,
            body,
            arrayBuffer: async (): Promise<ArrayBuffer> => {
              throw failure;
            },
          }
        : null;
    await expect(verifyReferencedObjects(bucket, manifest, { streamHash: true })).rejects.toBe(
      failure,
    );
    expect(pulls).toBe(3);
  });
});

describe("oversized terminal", () => {
  test("is blocked terminal_too_large unread, its body cancelled", async () => {
    const key = terminalKey(SYNTHETIC_SOURCE, "oversized");
    let pulled = 0;
    let cancelled = 0;
    let buffered = 0;
    const bucket = new FakeR2Bucket();
    const object = {
      key,
      size: 8 * 1024 * 1024 + 1,
      etag: "etag-synthetic",
      checksums: {},
      body: new ReadableStream<Uint8Array>(
        {
          pull() {
            pulled += 1;
          },
          cancel() {
            cancelled += 1;
          },
        },
        new CountQueuingStrategy({ highWaterMark: 0 }),
      ),
      async arrayBuffer(): Promise<ArrayBuffer> {
        buffered += 1;
        throw new Error("synthetic_body_exceeds_memory");
      },
    };
    bucket.get = async (requested) => (requested === key ? object : null);
    expect(await readTerminal(bucket, SYNTHETIC_SOURCE, "oversized")).toEqual({
      outcome: "blocked",
      key,
      reasonCode: "terminal_too_large",
      stored: {
        body: "unread",
        byteSize: 8 * 1024 * 1024 + 1,
        etag: "etag-synthetic",
        nativeSha256: null,
      },
    });
    expect({ pulled, cancelled, buffered }).toEqual({ pulled: 0, cancelled: 1, buffered: 0 });
  });
});
