import type { User } from "../../shared/types/index.ts";
import type { AccountsBearerAuthContext } from "./accounts-bearer.ts";

export type ApiVariables = {
  user?: User;
  accounts_bearer?: AccountsBearerAuthContext;
};
