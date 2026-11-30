/** Prints config paths as JSON; run in a fresh process because config.mjs resolves at import time. */
import { HUB_ROOT, SEARCH_ROOTS, INTEGRATIONS, CONFIG_PATHS_READ, CONFIG_PATH_ERRORS } from "../../lib/core/config.mjs";

console.log(JSON.stringify({ HUB_ROOT, SEARCH_ROOTS, INTEGRATIONS, CONFIG_PATHS_READ, CONFIG_PATH_ERRORS }));
