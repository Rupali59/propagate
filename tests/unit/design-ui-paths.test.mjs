// lib/design/ui-paths.mjs (propagate#528): what counts as a UI path, once, for the dispatch hook and `design floor`.
import { test } from "node:test";
import assert from "node:assert/strict";

import { compileGlobs, isUiPath, normalizePath, uiPathsIn } from "../../lib/design/ui-paths.mjs";

test("web UI paths: app, components, and the four extensions", { tags: ["unit"] }, () => {
  for (const p of ["app/page.ts", "src/app/dashboard/layout.ts", "components/Button.ts", "src/components/a/b.ts", "x/y/Card.tsx", "z.jsx", "styles/site.css", "public/index.html", "./components/x.ts"]) {
    assert.equal(isUiPath(p), true, p);
  }
});

test("the exclusions: app/api and route files are not UI, and neither are plain source files", { tags: ["unit"] }, () => {
  for (const p of ["app/api/x/route.ts", "src/app/api/y/handler.ts", "app/feed/route.ts", "app/feed/route.js", "lib/util.ts", "server/db.ts", "README.md", "package.json"]) {
    assert.equal(isUiPath(p), false, p);
  }
});

test("Flutter UI paths: screen, page and widget files, and the widgets, screens and pages folders under lib", { tags: ["unit"] }, () => {
  for (const p of ["lib/home_screen.dart", "lib/a/b_page.dart", "lib/c/d_widget.dart", "lib/ui/widgets/x.dart", "lib/features/auth/screens/login.dart", "lib/pages/x.dart"]) {
    assert.equal(isUiPath(p), true, p);
  }
  for (const p of ["lib/models/user.dart", "lib/services/api.dart", "test/widgets/x_test.dart", "widgets/x.dart"]) assert.equal(isUiPath(p), false, p);
});

test("a directory glob is anchored at the repo root: an absolute path through a folder named app or components is not UI", { tags: ["unit"] }, () => {
  assert.equal(isUiPath("/work/app/server.ts"), false);
  assert.equal(isUiPath("/work/components/server.ts"), false);
  assert.equal(isUiPath("/work/app/server.tsx"), true, "an extension glob matches anywhere");
});

test("project globs add UI paths and never remove the defaults", { tags: ["unit"] }, () => {
  const extra = compileGlobs(["ui/**/*.ts", "  ", 5, null]);
  assert.equal(extra.length, 1, "non-string and blank globs are dropped");
  assert.equal(isUiPath("ui/forms/a.ts", extra), true);
  assert.equal(isUiPath("ui/forms/a.ts"), false);
  assert.equal(isUiPath("components/a.ts", extra), true);
  assert.deepEqual(compileGlobs("not a list"), []);
});

test("uiPathsIn: finds paths in prose, strips punctuation and line suffixes, and reads a directory glob as its directory", { tags: ["unit"] }, () => {
  const text = "Edit `components/Nav.tsx:12`, then (app/dashboard/page.ts). Leave app/api/x/route.ts and lib/util.ts alone. Also components/** and *.css.";
  assert.deepEqual(uiPathsIn(text), ["components/Nav.tsx", "app/dashboard/page.ts", "components/**", "*.css"]);
});

test("uiPathsIn: nothing UI is nothing, and the same path is reported once", { tags: ["unit"] }, () => {
  assert.deepEqual(uiPathsIn("change lib/util.ts and app/api/a/route.ts, docs/guide.md"), []);
  assert.deepEqual(uiPathsIn(""), []);
  assert.deepEqual(uiPathsIn(undefined), []);
  assert.deepEqual(uiPathsIn("components/a.tsx components/a.tsx ./components/a.tsx"), ["components/a.tsx"]);
});

test("normalizePath drops a leading ./ and turns backslashes into slashes", { tags: ["unit"] }, () => {
  assert.equal(normalizePath("./a\\b/c.tsx"), "a/b/c.tsx");
});
