import { Hono } from "hono";
import { z } from "zod";
import { discoverMcpServerCards } from "../../../application/services/platform/mcp/server-cards.ts";
import { spaceAccess, type SpaceAccessRouteEnv } from "../route-auth.ts";
import { zValidator } from "../zod-validator.ts";
import {
  serializeMcpCandidateMetadata,
  serializeMcpCandidateProvenance,
} from "./discovery-dto.ts";

const querySchema = z.object({
  workspaceId: z.string().min(1).max(160).optional(),
  workspace_id: z.string().min(1).max(160).optional(),
  spaceId: z.string().min(1).max(160).optional(),
  space_id: z.string().min(1).max(160).optional(),
  domain: z.string().min(1).max(253),
});

const routes = new Hono<SpaceAccessRouteEnv>();

routes.get(
  "/discover",
  spaceAccess(),
  zValidator("query", querySchema),
  async (c) => {
    const result = await discoverMcpServerCards(c.env, {
      spaceId: c.get("spaceId"),
      domain: c.req.valid("query").domain,
    });
    return c.json({
      data: {
        domain: result.domain,
        catalog_url: result.catalogUrl,
        experimental: result.experimental,
        candidates: result.candidates.map((candidate) => ({
          ...serializeMcpCandidateMetadata(candidate),
          packages: candidate.packages,
          provenance: candidate.provenance.map((source) => ({
            ...serializeMcpCandidateProvenance(source),
            card_url: source.cardUrl ?? null,
          })),
        })),
        failures: result.failures.map((failure) => ({
          entry_identifier: failure.entryIdentifier,
          message: failure.message,
        })),
      },
    });
  },
);

export default routes;
