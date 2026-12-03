import { createReadStream } from "node:fs";
import { createGunzip } from "node:zlib";

import { hasAsciiControlCharacter } from "./cloudflare-api.ts";
import { ProductionDeployError, refuse } from "./cloudflare-production-errors.ts";

export const MAX_EXPANDED_WORKER_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_WORKER_ARCHIVE_ENTRIES = 20_000;
const MAX_ARCHIVE_PATH_BYTES = 4_096;
const TAR_BLOCK_BYTES = 512;

function tarNumber(field: Uint8Array, label: string): number {
  if ((field[0] ?? 0) >= 0x80) {
    return refuse(`the published Worker archive contains an unsafe ${label} encoding`);
  }
  const end = field.indexOf(0);
  const bytes = end === -1 ? field : field.subarray(0, end);
  const text = Buffer.from(bytes).toString("ascii").trim();
  if (!/^[0-7]+$/u.test(text)) {
    return refuse(`the published Worker archive contains an unsafe ${label}`);
  }
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    return refuse(`the published Worker archive contains an unsafe ${label}`);
  }
  return value;
}

function tarText(field: Uint8Array, label: string): string {
  const end = field.indexOf(0);
  const bytes = end === -1 ? field : field.subarray(0, end);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return refuse(`the published Worker archive contains an unsafe ${label}`);
  }
  if (text.length === 0 || Buffer.byteLength(text) > MAX_ARCHIVE_PATH_BYTES) {
    return refuse(`the published Worker archive contains an unsafe ${label}`);
  }
  return text;
}

function canonicalArchivePath(name: string, directory: boolean): string {
  let value = name;
  while (value.startsWith("./")) value = value.slice(2);
  if (directory && value.endsWith("/")) value = value.slice(0, -1);
  if (value === "." || value === "") return "";
  if (
    value.startsWith("/") ||
    value.includes("\\") ||
    value.endsWith("/") ||
    hasAsciiControlCharacter(value)
  ) {
    return refuse("the published Worker archive contains an unsafe path");
  }
  const segments = value.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    return refuse("the published Worker archive contains an unsafe path");
  }
  return segments.join("/");
}

export async function inspectWorkerArchive(archive: string): Promise<void> {
  const seen = new Map<string, "directory" | "file">();
  let pending = Buffer.alloc(0);
  let bodyBytes = 0;
  let expandedBytes = 0;
  let zeroBlocks = 0;
  let ended = false;
  const input = createReadStream(archive);
  const uncompressed = input.pipe(createGunzip());
  try {
    for await (const value of uncompressed) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      expandedBytes += chunk.byteLength;
      if (expandedBytes > MAX_EXPANDED_WORKER_ARCHIVE_BYTES) {
        return refuse("the published Worker archive exceeds its expanded byte bound");
      }
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      while (pending.length > 0) {
        if (ended) {
          if (pending.some((byte) => byte !== 0)) {
            return refuse("the published Worker archive contains unsafe trailing data");
          }
          pending = Buffer.alloc(0);
          break;
        }
        if (bodyBytes > 0) {
          const consumed = Math.min(bodyBytes, pending.length);
          pending = pending.subarray(consumed);
          bodyBytes -= consumed;
          continue;
        }
        if (pending.length < TAR_BLOCK_BYTES) break;
        const header = pending.subarray(0, TAR_BLOCK_BYTES);
        pending = pending.subarray(TAR_BLOCK_BYTES);
        if (header.every((byte) => byte === 0)) {
          zeroBlocks += 1;
          if (zeroBlocks === 2) ended = true;
          continue;
        }
        if (zeroBlocks !== 0) {
          return refuse("the published Worker archive contains unsafe data after its end marker");
        }
        const storedChecksum = tarNumber(header.subarray(148, 156), "header checksum");
        let actualChecksum = 0;
        for (let index = 0; index < header.length; index += 1) {
          actualChecksum += index >= 148 && index < 156 ? 0x20 : header[index]!;
        }
        if (storedChecksum !== actualChecksum) {
          return refuse("the published Worker archive contains an unsafe header checksum");
        }
        const name = tarText(header.subarray(0, 100), "path");
        const prefixBytes = header.subarray(345, 500);
        const prefixEnd = prefixBytes.indexOf(0);
        const prefixRaw = prefixEnd === -1
          ? prefixBytes
          : prefixBytes.subarray(0, prefixEnd);
        let prefix = "";
        if (prefixRaw.some((byte) => byte !== 0 && byte !== 0x20)) {
          prefix = tarText(prefixRaw, "path prefix");
        }
        const typeByte = header[156] ?? 0;
        const kind = typeByte === 0 || typeByte === 0x30
          ? "file" as const
          : typeByte === 0x35
            ? "directory" as const
            : null;
        if (kind === null) {
          const linked = typeByte === 0x31 || typeByte === 0x32;
          return refuse(
            `the published Worker archive contains an unsafe ${linked ? "link" : "special"} entry`,
          );
        }
        const path = canonicalArchivePath(
          prefix ? `${prefix}/${name}` : name,
          kind === "directory",
        );
        if ((path === "" && kind !== "directory") || seen.has(path)) {
          return refuse("the published Worker archive contains a duplicate or unsafe entry");
        }
        for (const [parent, parentKind] of seen) {
          if (parentKind === "file" && parent !== "" && path.startsWith(`${parent}/`)) {
            return refuse("the published Worker archive contains an unsafe file parent");
          }
        }
        seen.set(path, kind);
        if (seen.size > MAX_WORKER_ARCHIVE_ENTRIES) {
          return refuse("the published Worker archive exceeds its entry bound");
        }
        const size = tarNumber(header.subarray(124, 136), "entry size");
        if (kind === "directory" && size !== 0) {
          return refuse("the published Worker archive contains an unsafe directory size");
        }
        if (size > MAX_EXPANDED_WORKER_ARCHIVE_BYTES) {
          return refuse("the published Worker archive exceeds its expanded byte bound");
        }
        bodyBytes = Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
      }
    }
  } catch (error) {
    if (error instanceof ProductionDeployError) throw error;
    return refuse("the published Worker archive is not a bounded gzip tar stream");
  } finally {
    input.destroy();
    uncompressed.destroy();
  }
  if (!ended || bodyBytes !== 0 || pending.length !== 0) {
    refuse("the published Worker archive ended before a complete bounded tar stream");
  }
  for (const [path, kind] of [
    ["worker/index.js", "file"],
    ["assets", "directory"],
    ["asset-manifest.json", "file"],
  ] as const) {
    if (seen.get(path) !== kind) {
      refuse(`the published Worker archive does not contain the required ${path}`);
    }
  }
  if (![...seen.entries()].some(([path, kind]) => kind === "file" && path.startsWith("assets/"))) {
    refuse("the published Worker archive contains no static asset file");
  }
}
