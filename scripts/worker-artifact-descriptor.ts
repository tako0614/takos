export const DIGEST_REF =
  /^registry\.cloudflare\.com\/([0-9a-f]{32})\/(takos-agent)@(sha256:[0-9a-f]{64})$/u;
export const PUBLIC_AGENT_DIGEST_REF =
  /^ghcr\.io\/tako0614\/takos-agent@(sha256:[0-9a-f]{64})$/u;
export const SHA256 = /^sha256:[0-9a-f]{64}$/u;
export const COMMIT = /^[0-9a-f]{40}$/u;
export const SEMVER_TAG = /^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u;
export const MAX_WORKER_ARCHIVE_BYTES = 64 * 1024 * 1024;
const BARE_SHA256 = /^[0-9a-f]{64}$/u;

export type WorkerArtifactManifest = Readonly<{
  kind: "takos.worker-artifact@v3";
  app: "takos";
  commit: string | null;
  ref: string;
  workflowRun: string | null;
  releaseTag: string;
  artifact: Readonly<{
    filename: "takos-worker-release.tar.gz";
    url: string;
    sha256: string;
    sha256Prefixed: string;
    size: number;
    contentType: "application/gzip";
  }>;
  assetManifest: "asset-manifest.json";
  containerImages: Readonly<{
    executor?: string;
    publicAgent?: string;
  }>;
  manifestUrl: string;
}>;

export type WorkerArtifactDescriptor = WorkerArtifactManifest & Readonly<{
  commit: string;
  workflowRun: null;
}>;

/**
 * The published release record for one Takos commit: the Worker archive's URL,
 * exact size and SHA-256, and the digest-pinned agent images. The canonical
 * descriptor describes immutable published bytes.
 */
export function parseCanonicalWorkerArtifactDescriptor(
  bytes: Uint8Array,
): WorkerArtifactDescriptor {
  let text: string;
  let value: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    value = JSON.parse(text) as unknown;
  } catch {
    throw new Error("Worker artifact descriptor is invalid JSON");
  }
  const input = exactRecord(value, [
    "app",
    "artifact",
    "assetManifest",
    "commit",
    "containerImages",
    "kind",
    "manifestUrl",
    "ref",
    "releaseTag",
    "workflowRun",
  ]);
  const artifact = exactRecord(input.artifact, [
    "contentType",
    "filename",
    "sha256",
    "sha256Prefixed",
    "size",
    "url",
  ]);
  const images = jsonRecord(input.containerImages);
  const imageKeys = Object.keys(images).sort().join("\0");
  if (imageKeys !== "" && imageKeys !== "executor\0publicAgent") {
    throw new Error("Worker artifact descriptor schema is invalid");
  }
  if (
    input.kind !== "takos.worker-artifact@v3" ||
    input.app !== "takos" ||
    typeof input.commit !== "string" ||
    !COMMIT.test(input.commit) ||
    typeof input.ref !== "string" ||
    !SEMVER_TAG.test(input.ref) ||
    input.workflowRun !== null ||
    typeof input.releaseTag !== "string" ||
    !SEMVER_TAG.test(input.releaseTag) ||
    input.assetManifest !== "asset-manifest.json" ||
    typeof input.manifestUrl !== "string" ||
    artifact.filename !== "takos-worker-release.tar.gz" ||
    typeof artifact.url !== "string" ||
    typeof artifact.sha256 !== "string" ||
    !BARE_SHA256.test(artifact.sha256) ||
    typeof artifact.sha256Prefixed !== "string" ||
    !SHA256.test(artifact.sha256Prefixed) ||
    typeof artifact.size !== "number" ||
    !Number.isSafeInteger(artifact.size) ||
    artifact.size <= 0 ||
    artifact.size > MAX_WORKER_ARCHIVE_BYTES ||
    artifact.contentType !== "application/gzip" ||
    (imageKeys !== "" &&
      (typeof images.executor !== "string" ||
        !DIGEST_REF.test(images.executor) ||
        typeof images.publicAgent !== "string" ||
        !PUBLIC_AGENT_DIGEST_REF.test(images.publicAgent)))
  ) {
    throw new Error("Worker artifact descriptor schema is invalid");
  }
  const canonical = `${JSON.stringify(value, null, 2)}\n`;
  if (!bytesEqual(bytes, new TextEncoder().encode(canonical))) {
    throw new Error("Worker artifact descriptor JSON is not canonical");
  }
  return {
    kind: "takos.worker-artifact@v3",
    app: "takos",
    commit: input.commit,
    ref: input.ref,
    workflowRun: null,
    releaseTag: input.releaseTag,
    artifact: {
      filename: "takos-worker-release.tar.gz",
      url: artifact.url,
      sha256: artifact.sha256,
      sha256Prefixed: artifact.sha256Prefixed,
      size: artifact.size,
      contentType: "application/gzip",
    },
    assetManifest: "asset-manifest.json",
    containerImages: {
      ...(typeof images.executor === "string"
        ? { executor: images.executor }
        : {}),
      ...(typeof images.publicAgent === "string"
        ? { publicAgent: images.publicAgent }
        : {}),
    },
    manifestUrl: input.manifestUrl,
  };
}

function exactRecord(
  value: unknown,
  expectedKeys: readonly string[],
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join("\0") !== [...expectedKeys].sort().join("\0")
  ) {
    throw new Error("Worker artifact descriptor schema is invalid");
  }
  return value as Record<string, unknown>;
}

function jsonRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Worker artifact descriptor schema is invalid");
  }
  return value as Record<string, unknown>;
}

export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength &&
    left.every((value, index) => value === right[index]);
}
