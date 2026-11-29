import type { Env } from "../../../shared/types/index.ts";
import { validateInternalApiAccess } from "../../middleware/internal-access.ts";

export function internalAccessFailure(
  c: { req: { url: string; header(name: string): string | undefined }; env: Env },
): { status: 403; body: { error: { code: string; message: string } } } | null {
  const access = validateInternalApiAccess(c.req.url, c.env, (name) =>
    c.req.header(name),
  );
  if (access.ok) return null;
  return {
    status: access.status,
    body: { error: { code: "FORBIDDEN", message: access.message } },
  };
}
