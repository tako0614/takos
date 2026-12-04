import { join, resolve } from "node:path";

import type { WorkerReleaseSmokeResult } from "./smoke-worker-release-artifact.ts";
import {
  COMMIT,
  DIGEST_REF,
  PUBLIC_AGENT_DIGEST_REF,
  SEMVER_TAG,
  SHA256,
} from "./worker-artifact-descriptor.ts";

export const REPOSITORY = "tako0614/takos";
export const IMAGE_NAMES = ["takos-agent"] as const;
export const ACCOUNT_ID = /^[0-9a-f]{32}$/u;
export const MAX_IMAGE_LAYERS = 256;

/**
 * Registry-independent identity for a single-platform image manifest.
 *
 * Registry manifest digests are not sufficient here: registries may rewrite
 * the outer media type while preserving the image bytes.  The config digest
 * and ordered layer digests are the bounded, content-bearing identity we
 * record in release evidence instead.
 */
export type ImageContentIdentity = Readonly<{
  configDigest: string;
  layerDigests: readonly string[];
}>;

export type PreparedRecord = Readonly<{
  kind: "takos.release-artifact-prepare@v2";
  status: "prepared";
  tag: string;
  commit: string;
  version: string;
  repository: typeof REPOSITORY;
  accountId: string;
  portableCheck: { command: "bun run check"; status: "passed" };
  outputDir: string;
  descriptor: { path: string; digest: string; url: string; size: number };
  assets: readonly {
    name: string;
    path: string;
    digest: string;
    size: number;
  }[];
  images: Readonly<Record<(typeof IMAGE_NAMES)[number], string>>;
  publicAgentImage: string;
  imageContent: Readonly<{
    cloudflare: ImageContentIdentity;
    publicOci: ImageContentIdentity;
  }>;
  workerSmoke: WorkerReleaseSmokeResult;
  observedAt: string;
}>;

export function imageContentIdentityDiffers(
  left: ImageContentIdentity,
  right: ImageContentIdentity,
): boolean {
  return (
    left.configDigest !== right.configDigest ||
    left.layerDigests.length !== right.layerDigests.length ||
    left.layerDigests.some(
      (digest, index) => digest !== right.layerDigests[index],
    )
  );
}

export function parsePreparedRecord(value: unknown): PreparedRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("prepare evidence is invalid");
  }
  const input = value as Record<string, unknown>;
  if (
    input.kind !== "takos.release-artifact-prepare@v2" ||
    input.status !== "prepared" ||
    typeof input.tag !== "string" ||
    typeof input.commit !== "string" ||
    typeof input.version !== "string" ||
    input.repository !== REPOSITORY ||
    typeof input.accountId !== "string" ||
    !input.portableCheck ||
    typeof input.portableCheck !== "object" ||
    typeof input.outputDir !== "string" ||
    !input.descriptor ||
    typeof input.descriptor !== "object" ||
    !Array.isArray(input.assets) ||
    !input.images ||
    typeof input.images !== "object" ||
    typeof input.publicAgentImage !== "string" ||
    !input.imageContent ||
    typeof input.imageContent !== "object" ||
    !input.workerSmoke ||
    typeof input.workerSmoke !== "object" ||
    typeof input.observedAt !== "string"
  ) {
    throw new Error("prepare evidence is invalid");
  }
  const descriptor = input.descriptor as Record<string, unknown>;
  const portableCheck = input.portableCheck as Record<string, unknown>;
  const assets = input.assets.map((asset) => {
    if (!asset || typeof asset !== "object" || Array.isArray(asset)) {
      throw new Error("prepare evidence asset is invalid");
    }
    const record = asset as Record<string, unknown>;
    if (
      typeof record.name !== "string" ||
      typeof record.path !== "string" ||
      typeof record.digest !== "string" ||
      !SHA256.test(record.digest) ||
      typeof record.size !== "number" ||
      !Number.isSafeInteger(record.size) ||
      record.size <= 0
    ) {
      throw new Error("prepare evidence asset is invalid");
    }
    return {
      name: record.name,
      path: record.path,
      digest: record.digest,
      size: record.size,
    };
  });
  const imagesInput = input.images as Record<string, unknown>;
  const images = Object.fromEntries(
    IMAGE_NAMES.map((name) => {
      const reference = imagesInput[name];
      if (typeof reference !== "string" || !DIGEST_REF.test(reference)) {
        throw new Error(`prepare evidence image is invalid: ${name}`);
      }
      return [name, reference];
    }),
  ) as Record<(typeof IMAGE_NAMES)[number], string>;
  const imageContentInput = input.imageContent as Record<string, unknown>;
  const parseContentIdentity = (value: unknown): ImageContentIdentity => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("prepare evidence image content identity is invalid");
    }
    const record = value as Record<string, unknown>;
    if (
      typeof record.configDigest !== "string" ||
      !SHA256.test(record.configDigest) ||
      !Array.isArray(record.layerDigests) ||
      record.layerDigests.length > MAX_IMAGE_LAYERS ||
      record.layerDigests.some(
        (digest) => typeof digest !== "string" || !SHA256.test(digest),
      )
    ) {
      throw new Error("prepare evidence image content identity is invalid");
    }
    return {
      configDigest: record.configDigest,
      layerDigests: [...record.layerDigests],
    };
  };
  const imageContent = {
    cloudflare: parseContentIdentity(imageContentInput.cloudflare),
    publicOci: parseContentIdentity(imageContentInput.publicOci),
  };
  const workerSmoke = parseWorkerSmoke(input.workerSmoke);
  if (
    !SEMVER_TAG.test(input.tag) ||
    !COMMIT.test(input.commit) ||
    `v${input.version}` !== input.tag ||
    !ACCOUNT_ID.test(input.accountId) ||
    portableCheck.command !== "bun run check" ||
    portableCheck.status !== "passed" ||
    typeof descriptor.path !== "string" ||
    typeof descriptor.digest !== "string" ||
    !SHA256.test(descriptor.digest) ||
    typeof descriptor.url !== "string" ||
    typeof descriptor.size !== "number" ||
    !Number.isSafeInteger(descriptor.size) ||
    descriptor.size <= 0
  ) {
    throw new Error("prepare evidence descriptor is invalid");
  }
  const expectedAssetNames = [
    "takos-worker-release.tar.gz",
    "takos-worker-release.tar.gz.sha256",
    "takos-artifact.json",
  ] as const;
  if (
    assets.length !== expectedAssetNames.length ||
    new Set(assets.map((asset) => asset.name)).size !== assets.length ||
    expectedAssetNames.some(
      (name) => !assets.some((asset) => asset.name === name),
    ) ||
    assets.some(
      (asset) =>
        resolve(asset.path) !==
        join(resolve(input.outputDir as string), asset.name),
    )
  ) {
    throw new Error("prepare evidence asset closure is invalid");
  }
  const descriptorAsset = assets.find(
    (asset) => asset.name === "takos-artifact.json",
  )!;
  if (
    descriptor.path !== descriptorAsset.path ||
    descriptor.digest !== descriptorAsset.digest ||
    descriptor.size !== descriptorAsset.size ||
    descriptor.url !==
      `https://github.com/${REPOSITORY}/releases/download/${input.tag}/takos-artifact.json` ||
    IMAGE_NAMES.some(
      (name) => (images[name].match(DIGEST_REF)?.[1] ?? "") !== input.accountId,
    ) ||
    !PUBLIC_AGENT_DIGEST_REF.test(input.publicAgentImage) ||
    imageContentIdentityDiffers(imageContent.cloudflare, imageContent.publicOci) ||
    workerSmoke.archiveDigest !==
      assets.find((asset) => asset.name === "takos-worker-release.tar.gz")?.digest
  ) {
    throw new Error("prepare evidence identity closure is invalid");
  }
  return {
    kind: "takos.release-artifact-prepare@v2",
    status: "prepared",
    tag: input.tag,
    commit: input.commit,
    version: input.version,
    repository: REPOSITORY,
    accountId: input.accountId,
    portableCheck: { command: "bun run check", status: "passed" },
    outputDir: input.outputDir,
    descriptor: {
      path: descriptor.path,
      digest: descriptor.digest,
      url: descriptor.url,
      size: descriptor.size,
    },
    assets,
    images,
    publicAgentImage: input.publicAgentImage,
    imageContent,
    workerSmoke,
    observedAt: input.observedAt,
  };
}

function parseWorkerSmoke(value: unknown): WorkerReleaseSmokeResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("prepare evidence Worker smoke is invalid");
  }
  const input = value as Record<string, unknown>;
  const health = input.health as Record<string, unknown> | undefined;
  const api = input.api as Record<string, unknown> | undefined;
  const discovery = input.productDiscovery as Record<string, unknown> | undefined;
  if (
    input.kind !== "takos.worker-release-smoke@v1" ||
    input.runtime !== "wrangler-local-workerd" ||
    typeof input.archiveDigest !== "string" ||
    !SHA256.test(input.archiveDigest) ||
    !health ||
    health.path !== "/health" ||
    health.status !== 200 ||
    typeof health.bodyDigest !== "string" ||
    !SHA256.test(health.bodyDigest) ||
    !api ||
    api.path !== "/api/auth/me" ||
    api.status !== 401 ||
    typeof api.bodyDigest !== "string" ||
    !SHA256.test(api.bodyDigest) ||
    !discovery ||
    discovery.path !== "/.well-known/takosumi" ||
    discovery.status !== 200 ||
    typeof discovery.bodyDigest !== "string" ||
    !SHA256.test(discovery.bodyDigest) ||
    discovery.apiPath !== "/api/v1"
  ) {
    throw new Error("prepare evidence Worker smoke is invalid");
  }
  return {
    kind: "takos.worker-release-smoke@v1",
    runtime: "wrangler-local-workerd",
    archiveDigest: input.archiveDigest,
    health: {
      path: "/health",
      status: 200,
      bodyDigest: health.bodyDigest,
    },
    api: {
      path: "/api/auth/me",
      status: 401,
      bodyDigest: api.bodyDigest,
    },
    productDiscovery: {
      path: "/.well-known/takosumi",
      status: 200,
      bodyDigest: discovery.bodyDigest,
      apiPath: "/api/v1",
    },
  };
}
