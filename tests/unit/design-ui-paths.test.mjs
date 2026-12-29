// lib/design/ui-paths.mjs (propagate#528): what counts as a UI path, once, for the dispatch hook and `design floor`.
import { test } from "node:test";
import assert from "node:assert/strict";

import { compileGlobs, isUiPath, normalizePath, tryGlob, uiPathsIn } from "../../lib/design/ui-paths.mjs";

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

test("test files are never UI, whatever the extension, and a project glob does not bring them back (#627)", { tags: ["unit"] }, () => {
  const extra = compileGlobs(["web/**"]);
  for (const p of ["web/tests/contests-pages.test.tsx", "components/Card.test.tsx", "app/page.spec.tsx", "src/__tests__/x.tsx", "e2e/home.tsx", "test/a.css", "spec/b.html"]) {
    assert.equal(isUiPath(p), false, p);
    assert.equal(isUiPath(p, extra), false, `${p} with a project glob`);
  }
  for (const p of ["components/Card.tsx", "app/contests/page.tsx", "web/latest.tsx", "components/testimonials/Quote.tsx"]) assert.equal(isUiPath(p), true, p);
  assert.deepEqual(uiPathsIn("change components/Card.tsx and its test components/Card.test.tsx"), ["components/Card.tsx"]);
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

test("glob tokens count through their directory prefix and extension", { tags: ["unit"] }, () => {
  assert.deepEqual(uiPathsIn("see app/**/*.tsx and src/components/**/*.tsx and **/*.tsx"), ["app/**/*.tsx", "src/components/**/*.tsx", "**/*.tsx"]);
  assert.deepEqual(uiPathsIn("app/** components/*"), ["app/**", "components/*"]);
  assert.deepEqual(uiPathsIn("app/**/*.py"), [], "a non-UI extension under app/ is not UI");
});

test("markdown bold and a line suffix are not part of the path", { tags: ["unit"] }, () => {
  assert.deepEqual(uiPathsIn("**Card.tsx** changes"), ["Card.tsx"]);
  assert.deepEqual(uiPathsIn("ui/Card.tsx:10-20"), ["ui/Card.tsx"]);
  assert.deepEqual(uiPathsIn("ui/Card.tsx#L12"), ["ui/Card.tsx"]);
  assert.deepEqual(uiPathsIn("ui/Card.tsx#L12-L20 ui/Row.tsx:7:3"), ["ui/Card.tsx", "ui/Row.tsx"]);
});

test("route segments in brackets and parentheses stay whole", { tags: ["unit"] }, () => {
  assert.deepEqual(uiPathsIn("app/[slug]/page.tsx"), ["app/[slug]/page.tsx"]);
  assert.deepEqual(uiPathsIn("app/(shop)/page.ts"), ["app/(shop)/page.ts"]);
  assert.deepEqual(uiPathsIn("app/[slug]/route.ts app/(api)/hook/route.ts"), [], "route handlers are not UI, and are not read as `app/`");
  assert.deepEqual(uiPathsIn("(see app/x.ts) and [components/A.ts]"), ["app/x.ts", "components/A.ts"], "wrapping brackets are dropped");
});

test("URLs are ignored, and non-UI extensions under app/ and components/ do not count", { tags: ["unit"] }, () => {
  assert.deepEqual(uiPathsIn("https://example.test/app/page.tsx www.example.test/components/A.tsx"), []);
  for (const f of ["app/seed.py", "app/notes.txt", "app/main.go", "app/a.rb", "app/q.sql", "app/c.json", "components/README.md"]) assert.equal(isUiPath(f), false, f);
  assert.equal(isUiPath("app/page.ts"), true);
});

test("a hostile token is linear: long punctuation runs and bracket runs finish fast", { tags: ["unit"] }, () => {
  const t0 = Date.now();
  uiPathsIn(`${"a".repeat(300000)}${"!".repeat(300000)} ${"?:".repeat(100000)} ${"(".repeat(50000)} ${("(".repeat(400) + "x ").repeat(3000)}`);
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  assert.deepEqual(uiPathsIn("ends with bangs: Card.tsx!!!???"), ["Card.tsx"]);
});

test("tryGlob and compileGlobs drop what cannot compile instead of throwing", { tags: ["unit"] }, () => {
  assert.equal(tryGlob(5), null);
  assert.equal(tryGlob("  "), null);
  assert.ok(tryGlob("ui/**/*.ts") instanceof RegExp);
  assert.doesNotThrow(() => compileGlobs(["[bad", "{a,b", "ok/*.ts", 3]));
  assert.ok(compileGlobs(["ok/*.ts", "[bad"]).length >= 1);
});
