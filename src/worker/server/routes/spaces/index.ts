import { Hono } from "hono";
import type { Env } from "../../../shared/types/index.ts";
import type { ApiVariables } from "../../middleware/api-context.ts";

import spacesBase from "./routes.ts";
import spacesStorage from "./storage.ts";
import spacesTools from "./tools.ts";

const spaces = new Hono<{ Bindings: Env; Variables: ApiVariables }>();

spaces.route("/", spacesBase);
spaces.route("/", spacesStorage);
spaces.route("/", spacesTools);

export default spaces;
