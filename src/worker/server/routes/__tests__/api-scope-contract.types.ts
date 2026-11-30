import type {
  API_BEARER_SCOPES,
  ApiBearerScopeName,
} from "../../../shared/types/api-scopes.ts";
import type {
  requireAnyAuth,
  requireOAuthAuth,
} from "../../middleware/oauth-auth.ts";
import type { requireOAuthScope } from "../spaces/storage-operations.ts";

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends
    (<Value>() => Value extends Right ? 1 : 2) ? true : false;
type Assert<Value extends true> = Value;

type _CatalogKeysAreScopeNames = Assert<
  Equal<ApiBearerScopeName, keyof typeof API_BEARER_SCOPES>
>;
type _ScopeNamesRemainFinite = Assert<
  Equal<string extends ApiBearerScopeName ? true : false, false>
>;
type _RetiredGitScopeIsRejected = Assert<
  Equal<"repos:read" extends ApiBearerScopeName ? true : false, false>
>;
type _OAuthRequiredScopesAreCatalogNames = Assert<
  Equal<Parameters<typeof requireOAuthAuth>[0], ApiBearerScopeName[] | undefined>
>;
type _AnyAuthRequiredScopesAreCatalogNames = Assert<
  Equal<Parameters<typeof requireAnyAuth>[0], ApiBearerScopeName[] | undefined>
>;
type _StorageRequiredScopeIsCatalogName = Assert<
  Equal<Parameters<typeof requireOAuthScope>[0], ApiBearerScopeName>
>;
