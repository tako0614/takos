import type {
  McpRegistryCandidateProvenance,
  McpRegistrySearchCandidate,
} from "../../../application/services/platform/mcp/registry-sources.ts";

export function serializeMcpCandidateMetadata(candidate: McpRegistrySearchCandidate) {
  return {
    name: candidate.name,
    title: candidate.title,
    description: candidate.description,
    version: candidate.version,
    url: candidate.url,
    transport: candidate.transport,
    repository_url: candidate.repositoryUrl,
    repository_subfolder: candidate.repositorySubfolder,
    requires_configuration: candidate.requiresConfiguration,
  };
}

export function serializeMcpCandidateProvenance(source: McpRegistryCandidateProvenance) {
  return {
    source_id: source.sourceId,
    source_name: source.sourceName,
    source_kind: source.sourceKind,
    base_url: source.baseUrl,
    priority: source.priority,
    preview: source.preview,
    best_effort: source.bestEffort,
    server_name: source.serverName,
    server_version: source.serverVersion,
  };
}
