/**
 * Skip reasons for tests that need something a hosted Linux runner does not have (#511).
 *
 * Each export is a node:test `skip` value: `false` when the thing is present (the test runs), a reason string
 * when it is not. A skip is never silent (rule:discernment-checks §2): node prints `# SKIP <reason>` for it and
 * the workflow's job summary lists every one by name (scripts/ci-skip-summary.mjs). The condition tests the
 * thing itself, not the OS name, so the test runs wherever the thing exists.
 */
import { resolveTag } from "../../lib/reminders/tags.mjs";

/** The test shells out to `plutil`, which exists only on macOS. */
export const needsPlutil = process.platform === "darwin" ? false : "needs macOS: it runs plutil, which a Linux runner does not have";

/**
 * The test routes a reminder through the REAL tag table, which is derived from the `.sidecar.yml` files of the
 * author's workspace tree. A runner with a bare checkout has no such tree, so `#ccusage` resolves to nothing.
 */
export const needsWorkspaceTree = resolveTag("ccusage")
  ? false
  : "needs the author's workspace tree: the real tag table (derived from .sidecar.yml files) declares no #ccusage here";
