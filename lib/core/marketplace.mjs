import { CONFIG } from "./config.mjs";

/**
 * The name of the operator's own plugin marketplace. It is the launchd label domain
 * (`com.<name>.propagate.watcher`), the promoted-skills plugin and the `<plugin>@<name>`
 * key in enabledPlugins, so it must match the machine. It is operator-local on purpose:
 * this repo is public, so the real value lives in `config.yml` (`marketplace:`) or
 * `PROPAGATE_MARKETPLACE`, never in a tracked file (#486). The built-in default is a
 * stand-in, correct on no real machine: set the key on every machine that has installed
 * the launchd jobs, or their labels will not match.
 */
export const MARKETPLACE_NAME = process.env.PROPAGATE_MARKETPLACE || (typeof CONFIG.marketplace === "string" && CONFIG.marketplace) || "the-consultancy";
