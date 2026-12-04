import {
  isLocalhost,
  isPrivateIP,
} from "@takos/worker-platform-utils/validation";
import type { Env } from "../../../shared/types/index.ts";

export function validateNotificationPushGatewayUrl(
  value: string,
  options: {
    readonly allowedHosts?: string;
    readonly allowInsecureLoopback?: boolean;
  } = {},
):
  | { readonly ok: true; readonly url: string }
  | {
      readonly ok: false;
      readonly reason: string;
    } {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: "gateway URL is invalid" };
  }

  if (url.username || url.password) {
    return { ok: false, reason: "gateway URL must not contain credentials" };
  }
  if (url.hash) {
    return { ok: false, reason: "gateway URL must not contain a fragment" };
  }
  const hostname = normalizeHostname(url.hostname);
  const insecureLoopback =
    url.protocol === "http:" &&
    options.allowInsecureLoopback === true &&
    isExplicitLoopbackHostname(hostname);
  if (url.protocol !== "https:" && !insecureLoopback) {
    return { ok: false, reason: "gateway URL must use https" };
  }
  if (!insecureLoopback && url.port && url.port !== "443") {
    return { ok: false, reason: "gateway URL must use its default port" };
  }
  if (insecureLoopback && url.port === "0") {
    return { ok: false, reason: "gateway URL port is invalid" };
  }
  if (
    !insecureLoopback &&
    (!hostname ||
      isLocalhost(hostname) ||
      isPrivateIP(hostname) ||
      (!hostname.includes(".") && !hostname.includes(":")))
  ) {
    return { ok: false, reason: "gateway host must be a public hostname" };
  }
  if (!insecureLoopback && !hostAllowed(hostname, options.allowedHosts)) {
    return { ok: false, reason: "gateway host is not allowed" };
  }

  url.hostname = hostname.includes(":") ? `[${hostname}]` : hostname;
  return { ok: true, url: url.toString() };
}

function normalizeHostname(hostname: string): string {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[([^\]]+)\]$/u, "$1");
  return normalized.endsWith(".") ? normalized.slice(0, -1) : normalized;
}

function isExplicitLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "::1" ||
    /^127(?:\.\d{1,3}){3}$/u.test(hostname)
  );
}

export function isNotificationPushInsecureLoopbackEnabled(
  env: Pick<Env, "TAKOS_NOTIFICATION_PUSH_ALLOW_INSECURE_LOOPBACK">,
): boolean {
  return (
    env.TAKOS_NOTIFICATION_PUSH_ALLOW_INSECURE_LOOPBACK?.trim().toLowerCase() ===
    "true"
  );
}

function hostAllowed(hostname: string, allowlist: string | undefined): boolean {
  const entries = (allowlist ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (entries.length === 0) return false;
  return entries.some((entry) => {
    if (entry === "*") return true;
    if (entry.startsWith("*.")) {
      const suffix = entry.slice(1);
      return hostname.endsWith(suffix) && hostname !== suffix.slice(1);
    }
    return hostname === entry;
  });
}
