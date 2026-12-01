import type { RawArtifact, StoredArtifact } from "./types";
import { sha256Hex } from "../../../packages/collection/src/digest";

export async function storeArtifact(options: {
  bucket: R2Bucket;
  prefix: string;
  artifact: RawArtifact;
}): Promise<StoredArtifact> {
  if (!/^[a-z0-9-]+$/u.test(options.artifact.dataset)) {
    throw new Error("V Point Pay artifact dataset contains unsafe characters");
  }
  if (!/^[a-z0-9.-]+$/u.test(options.artifact.filename)) {
    throw new Error("V Point Pay artifact filename contains unsafe characters");
  }
  const bytes = new TextEncoder().encode(options.artifact.body);
  const sha256 = await sha256Hex(bytes);
  const key = `${options.prefix}/${options.artifact.filename}`;
  await options.bucket.put(key, options.artifact.body, {
    httpMetadata: { contentType: options.artifact.mediaType },
    customMetadata: {
      dataset: options.artifact.dataset,
      sha256,
    },
  });
  return {
    dataset: options.artifact.dataset,
    key,
    mediaType: options.artifact.mediaType,
    sha256,
    bytes: bytes.byteLength,
  };
}
