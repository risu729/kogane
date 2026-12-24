// A terminal the reader refuses as `terminal_too_large` is recorded without ever
// holding its bytes whole, and its bytes are read once per object: not when CORE
// already recorded the object, when R2 keeps its SHA-256, or over the byte cap.
//
// The reader refuses anything over 8 MiB, and an object of that kind can be
// any size R2 stores: larger than a Worker's memory, if something outside the
// collectors put it there. Reading it into one buffer to hash it would end the
// invocation at `collection_scan` on every tick, skip every later lane and
// never move the cursor. The bodies here are generated on demand, one chunk
// per read, and the generated object refuses `arrayBuffer()` the way a body
// larger than memory cannot be buffered; nothing synthetic resembles a
// provider's bytes.
import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import {
  hexToBytes,
  type R2ObjectBodyLike,
  type R2ObjectLike,
} from "../../../packages/collection/src/bucket.ts";
import { sha256Hex } from "../../../packages/collection/src/digest.ts";
import { terminalKey } from "../../../packages/collection/src/keys.ts";
import { MAX_HASHED_TERMINAL_BYTES } from "../../../packages/application/src/collection/index.ts";
import { collectionScan, registerCollectionRun } from "../src/collection/index.ts";
import {
  collectionHarness,
  persistSyntheticRun,
  rows,
  SOURCE,
  type CollectionHarness,
} from "./collection-harness.ts";

const MIB = 1024 * 1024;
const CHUNK = 64 * 1024;

/** Chunk `index` of a generated body: a fixed pattern stamped with its index. */
const PATTERN = Uint8Array.from({ length: CHUNK }, (_, at) => (at * 7 + 13) & 0xff);
function chunkAt(index: number, length: number): Uint8Array {
  const chunk = PATTERN.slice(0, length);
  if (length >= 4) new DataView(chunk.buffer).setUint32(0, index);
  return chunk;
}

function* chunksOf(size: number): Generator<Uint8Array> {
  for (let offset = 0, index = 0; offset < size; offset += CHUNK, index += 1) {
    yield chunkAt(index, Math.min(CHUNK, size - offset));
  }
}

/** SHA-256 of a generated body, computed independently of the code under test. */
function generatedDigest(size: number): string {
  const hash = createHash("sha256");
  for (const chunk of chunksOf(size)) hash.update(chunk);
  return hash.digest("hex");
}

/** What one `get` of the generated terminal did with its body. */
interface Reads {
  arrayBufferCalls: number;
  chunksPulled: number;
  bytesPulled: number;
  /** The most bytes the body's own queue ever held. */
  queuedHighWater: number;
}

/** What R2 keeps about the generated object besides its bytes. */
interface StoredAs {
  etag: string;
  /** The SHA-256 the writer declared on the put, when it did. */
  sha256?: string;
}

/**
 * A stored object whose body is generated as it is read. `buffered` decides
 * whether `arrayBuffer()` works (an object small enough to buffer) or refuses
 * (one larger than the memory a Worker has).
 */
function generatedObject(
  key: string,
  size: number,
  buffered: boolean,
  reads: Reads,
  stored: StoredAs,
) {
  const chunks = chunksOf(size);
  let queued = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const next = chunks.next();
        if (next.done) {
          controller.close();
          return;
        }
        reads.chunksPulled += 1;
        reads.bytesPulled += next.value.byteLength;
        controller.enqueue(next.value);
        queued = Math.max(0, -(controller.desiredSize ?? 0));
        reads.queuedHighWater = Math.max(reads.queuedHighWater, queued);
      },
    },
    // Pull only when a read is waiting, so the body never runs ahead of its reader.
    new CountQueuingStrategy({ highWaterMark: 0 }),
  );
  const object: R2ObjectBodyLike = {
    key,
    size,
    etag: stored.etag,
    checksums:
      stored.sha256 === undefined
        ? {}
        : { sha256: hexToBytes(stored.sha256).buffer as ArrayBuffer },
    httpMetadata: { contentType: "application/json" },
    body,
    async arrayBuffer() {
      reads.arrayBufferCalls += 1;
      if (!buffered) throw new Error("synthetic_body_exceeds_memory");
      const whole = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunksOf(size)) {
        whole.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return whole.buffer;
    },
  };
  return object;
}

/** The harness's bucket, with one terminal key served by a generated object. */
class GeneratedTerminalBucket extends FakeR2Bucket {
  readonly gets: Reads[] = [];
  stored: StoredAs = { etag: "etag-generated" };

  constructor(
    readonly key: string,
    readonly size: number,
    readonly buffered: boolean,
  ) {
    super();
  }

  override async head(key: string): Promise<R2ObjectLike | null> {
    if (key !== this.key) return super.head(key);
    return generatedObject(key, this.size, this.buffered, this.fresh(), this.stored);
  }

  override async get(key: string): Promise<R2ObjectBodyLike | null> {
    if (key !== this.key) return super.get(key);
    const reads = this.fresh();
    this.gets.push(reads);
    return generatedObject(key, this.size, this.buffered, reads, this.stored);
  }

  private fresh(): Reads {
    return { arrayBufferCalls: 0, chunksPulled: 0, bytesPulled: 0, queuedHighWater: 0 };
  }
}

/** A harness whose bucket serves `run-oversized`'s terminal as a generated object. */
async function oversizedHarness(size: number, buffered: boolean) {
  const harness: CollectionHarness = collectionHarness();
  const key = terminalKey(SOURCE, "run-oversized");
  const bucket = new GeneratedTerminalBucket(key, size, buffered);
  harness.bucket = bucket;
  harness.env.EVIDENCE = bucket as unknown as CollectionHarness["env"]["EVIDENCE"];
  // A placeholder so the key is listed; every `get` of it returns the generated object.
  await bucket.seed(key, new TextEncoder().encode("{}"), { contentType: "application/json" });
  return { harness, bucket, key };
}

interface RunRow {
  id: number;
  run_id: string;
  terminal_digest: string;
  blocked_code: string | null;
}

function runRow(harness: CollectionHarness, runId: string): RunRow[] {
  return rows<RunRow>(
    harness.db,
    "SELECT id, run_id, terminal_digest, blocked_code FROM collection_runs WHERE run_id = ?",
    runId,
  );
}

/** What each blocked `persisted` stage names as its evidence, oldest first. */
function blockedStages(harness: CollectionHarness): (string | null)[] {
  return rows<{ evidence_ref: string | null }>(
    harness.db,
    `SELECT evidence_ref FROM collection_run_stages
      WHERE stage = 'persisted' AND state = 'blocked' ORDER BY id`,
  ).map((row) => row.evidence_ref);
}

test("a terminal that cannot be buffered is blocked under its streamed digest, never buffered", async () => {
  const size = 40 * MIB + 3;
  const { harness, bucket } = await oversizedHarness(size, false);
  await persistSyntheticRun(harness, { run: { runId: "run-later" } });

  const summary = await collectionScan(harness.env);
  // The oversized terminal is a verdict, not a failure, and the page goes on.
  expect(summary).toMatchObject({ listed: 2, blocked: 1, registered: 1, failed: 0 });
  const [row] = runRow(harness, "run-oversized");
  expect(row?.blocked_code).toBe("terminal_too_large");
  expect(row?.terminal_digest).toBe(generatedDigest(size));

  // The reader's `get` stopped at the size; the digest's `get` streamed every
  // byte, one chunk per read, and never asked for the whole body.
  expect(bucket.gets).toHaveLength(2);
  const [readerGet, digestGet] = bucket.gets;
  expect(readerGet).toMatchObject({ arrayBufferCalls: 0, bytesPulled: 0 });
  expect(digestGet).toMatchObject({
    arrayBufferCalls: 0,
    bytesPulled: size,
    chunksPulled: Math.ceil(size / CHUNK),
  });
  expect(digestGet!.queuedHighWater).toBeLessThanOrEqual(1);

  expect(blockedStages(harness)).toEqual([`r2-object-v1:${size}:etag-generated`]);

  // A later sweep answers from the same row and reads no byte.
  bucket.gets.length = 0;
  expect(await collectionScan(harness.env)).toMatchObject({ blocked: 1, alreadyJudged: 1 });
  expect(bucket.gets).toMatchObject([{ arrayBufferCalls: 0, bytesPulled: 0 }]);
  expect(runRow(harness, "run-oversized")).toHaveLength(1);
  expect(blockedStages(harness)).toHaveLength(1);
});

test("the streamed digest is the digest the buffered read recorded before", async () => {
  // Just over the reader's cap, small enough that the earlier code could
  // buffer it: what that code recorded is what the streamed digest finds.
  const size = 8 * MIB + 1;
  const { harness, bucket, key } = await oversizedHarness(size, true);
  const earlier = await bucket.get(key);
  const buffered = await sha256Hex(new Uint8Array(await earlier!.arrayBuffer()));
  expect(buffered).toBe(generatedDigest(size));

  expect(
    await registerCollectionRun(harness.env, { source: SOURCE, runId: "run-oversized" }),
  ).toMatchObject({ outcome: "blocked", code: "terminal_too_large", recorded: false });
  const [row] = runRow(harness, "run-oversized");
  expect(row?.terminal_digest).toBe(buffered);
  // Registration itself never buffered it.
  expect(bucket.gets.slice(1).map((reads) => reads.arrayBufferCalls)).toEqual([0, 0]);
  bucket.gets.length = 0;

  // The same bytes again are the row already recorded, not a second identity.
  expect(
    await registerCollectionRun(harness.env, { source: SOURCE, runId: "run-oversized" }),
  ).toMatchObject({ outcome: "blocked", code: "terminal_too_large", recorded: true });
  expect(runRow(harness, "run-oversized")).toHaveLength(1);
  expect(bucket.gets).toMatchObject([{ bytesPulled: 0 }]);
});

const register = (harness: CollectionHarness) =>
  registerCollectionRun(harness.env, { source: SOURCE, runId: "run-oversized" });

test("the SHA-256 R2 keeps is recorded without reading a byte, whatever the size", async () => {
  for (const size of [8 * MIB + 1, MAX_HASHED_TERMINAL_BYTES + 1]) {
    const { harness, bucket } = await oversizedHarness(size, false);
    // R2 checked it on upload; the generated body is never asked.
    const sha256 = await sha256Hex(new TextEncoder().encode(`synthetic ${size}`));
    bucket.stored = { etag: "etag-checked", sha256 };
    expect(await register(harness)).toMatchObject({ outcome: "blocked", recorded: false });
    expect(runRow(harness, "run-oversized")).toMatchObject([
      { terminal_digest: sha256, blocked_code: "terminal_too_large" },
    ]);
    expect(blockedStages(harness)).toEqual([`r2-object-v1:${size}:etag-checked`]);
    expect(bucket.gets).toMatchObject([{ bytesPulled: 0 }]);
  }
});

test("a terminal over the cap is recorded under a digest of its size and etag, unread", async () => {
  const size = MAX_HASHED_TERMINAL_BYTES + 1;
  const { harness, bucket } = await oversizedHarness(size, false);
  expect(await register(harness)).toMatchObject({ outcome: "blocked", recorded: false });
  const reference = `r2-metadata-v1:${size}:etag-generated`;
  expect(runRow(harness, "run-oversized")).toMatchObject([
    {
      terminal_digest: createHash("sha256").update(reference).digest("hex"),
      blocked_code: "terminal_too_large",
    },
  ]);
  // The stage says that the digest is of metadata and proves no content.
  expect(blockedStages(harness)).toEqual([reference]);
  expect(await register(harness)).toMatchObject({ outcome: "blocked", recorded: true });
  expect(blockedStages(harness)).toHaveLength(1);

  // Another upload under the same key is another object.
  bucket.stored = { etag: "etag-other" };
  expect(await register(harness)).toMatchObject({ outcome: "blocked", recorded: false });
  expect(runRow(harness, "run-oversized")).toHaveLength(2);
  expect(bucket.gets.every((reads) => reads.bytesPulled === 0)).toBe(true);
});

test("a terminal at the cap is still hashed", async () => {
  const { harness, bucket } = await oversizedHarness(MAX_HASHED_TERMINAL_BYTES, false);
  await register(harness);
  expect(blockedStages(harness)).toEqual([
    `r2-object-v1:${MAX_HASHED_TERMINAL_BYTES}:etag-generated`,
  ]);
  expect(bucket.gets.at(-1)).toMatchObject({ bytesPulled: MAX_HASHED_TERMINAL_BYTES });
});

test("the same bytes under another etag are hashed once more and keep their row", async () => {
  // Also what a row whose stage names no object gets, on its next walk.
  const { harness, bucket } = await oversizedHarness(8 * MIB + 1, false);
  await register(harness);
  bucket.stored = { etag: "etag-reuploaded" };
  bucket.gets.length = 0;
  expect(await register(harness)).toMatchObject({ outcome: "blocked", recorded: true });
  expect(await register(harness)).toMatchObject({ outcome: "blocked", recorded: true });
  expect(bucket.gets.map((reads) => reads.bytesPulled)).toEqual([0, 8 * MIB + 1, 0]);
  expect(runRow(harness, "run-oversized")).toHaveLength(1);
  expect(blockedStages(harness)).toEqual([
    `r2-object-v1:${8 * MIB + 1}:etag-generated`,
    `r2-object-v1:${8 * MIB + 1}:etag-reuploaded`,
  ]);
});

test("a terminal replaced between the refusal and the hash is not recorded", async () => {
  const { harness, bucket } = await oversizedHarness(8 * MIB + 1, false);
  const get = bucket.get.bind(bucket);
  bucket.get = async (key) => {
    const object = await get(key);
    bucket.stored = { etag: "etag-replaced" };
    return object;
  };
  await expect(register(harness)).rejects.toThrow("terminal_changed");
  expect(runRow(harness, "run-oversized")).toEqual([]);
  expect(bucket.gets.map((reads) => reads.bytesPulled)).toEqual([0, 0]);
});

test("a corrupt terminal under the cap keeps the digest of its stored bytes", async () => {
  const harness = collectionHarness();
  const key = terminalKey(SOURCE, "run-corrupt");
  const bytes = new TextEncoder().encode('{"not":"a manifest"');
  await harness.bucket.seed(key, bytes, { contentType: "application/json" });
  let gets = 0;
  const get = harness.bucket.get.bind(harness.bucket);
  harness.bucket.get = (requested) => {
    gets += 1;
    return get(requested);
  };

  expect(
    await registerCollectionRun(harness.env, { source: SOURCE, runId: "run-corrupt" }),
  ).toMatchObject({ outcome: "blocked", code: "terminal_not_json" });
  const [row] = runRow(harness, "run-corrupt");
  expect(row?.terminal_digest).toBe(await sha256Hex(bytes));
  // The digest is of the very bytes the reader refused: no second read.
  expect(gets).toBe(1);
});

test("only the same run under the same contract version is answered from its row", async () => {
  // Two runs whose terminals are the same object to R2: one size, one etag.
  const { harness, bucket } = await oversizedHarness(8 * MIB + 1, false);
  await register(harness);
  const get = bucket.get.bind(bucket);
  const other = terminalKey(SOURCE, "run-other");
  bucket.get = (key) => get(key === other ? bucket.key : key);
  expect(
    await registerCollectionRun(harness.env, { source: SOURCE, runId: "run-other" }),
  ).toMatchObject({ outcome: "blocked", recorded: false });
  expect(runRow(harness, "run-other")).toHaveLength(1);

  // Stand-in for a bump of the contract version, in this synthetic store only.
  harness.db.exec(`
    DROP TRIGGER collection_runs_progress_only;
    UPDATE collection_runs SET registration_contract_version = 'terminal-registration-v0';
  `);
  expect(await register(harness)).toMatchObject({ outcome: "blocked", recorded: false });
  expect(runRow(harness, "run-oversized")).toHaveLength(2);
});
