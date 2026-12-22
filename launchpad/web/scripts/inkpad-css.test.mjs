// INK Launcher's stylesheet: node --test scripts/inkpad-css.test.mjs
// The sheet is made only from the files INK's pages reach. A file missed here would lose its styles on the live site, so
// the list is checked against the TypeScript compiler's own reading of every import.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import postcss from "postcss";
import tailwind from "tailwindcss";
import loadConfig from "tailwindcss/loadConfig.js";
const C = await import("../lib/inkpad/cssFiles.ts");
const ROOT = path.resolve(import.meta.dirname, "..");
process.chdir(ROOT); // (Tailwind reads its list from here, as the build does)
const rel = (f) => path.relative(ROOT, f);
const mine = new Set(C.inkCssFiles(ROOT).map(rel));

test("every file the compiler sees INK's pages import is in the list", () => {
  const seen = new Set(), todo = C.inkEntries(ROOT);
  while (todo.length) {
    const f = todo.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    if (!/\.(tsx?|jsx?|mjs)$/.test(f)) continue;
    for (const i of ts.preProcessFile(fs.readFileSync(f, "utf8"), true, true).importedFiles) { const to = C.inkResolve(ROOT, f, i.fileName); if (to) todo.push(to); }
  }
  const missed = [...seen].map(rel).filter((f) => /^(app|components)\/.*\.tsx?$/.test(f) && !mine.has(f));
  assert.deepEqual(missed, []);
  assert.ok(mine.size > 100, `${mine.size} files`);
});

test("an import by a computed name would be missed, so INK's own files have none", () => {
  const own = [...mine].filter((f) => /inkpad/.test(f));
  assert.ok(own.length > 30, `${own.length} own files`);
  for (const f of own) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, f), "utf8"), /\bimport\(\s*[^"'\s)]/, f);
});

test("INK's pages, its shared desk and its trade box are in; another site's pages are not", () => {
  for (const f of ["app/layout.tsx", "app/(inkpad)/ink/layout.tsx", "components/inkpad/InkHome.tsx", "components/bundle/MultiChainBundle.tsx"]) assert.ok(mine.has(f), f);
  for (const f of mine) assert.doesNotMatch(f, /^app\/\((?!inkpad\))/, f);
});

test("compiled for real: Tailwind reads every listed file (a folder named [address] or (inkpad) is easily skipped)", async () => {
  const base = loadConfig(path.join(ROOT, "tailwind.config.ts"));
  const sheet = async (content) => (await postcss([tailwind({ ...base, content })]).process("@tailwind components; @tailwind utilities;", { from: undefined })).css;
  const [want, got] = await Promise.all([sheet([{ raw: [...mine].map((f) => fs.readFileSync(path.join(ROOT, f), "utf8")).join("\n"), extension: "tsx" }]), sheet(C.inkCssGlobs())]);
  const rules = (css) => new Set(css.split("\n").filter((l) => /^\s*\./.test(l)));
  const a = rules(want), b = rules(got);
  assert.deepEqual([...a].filter((r) => !b.has(r)), []);
  assert.equal(got, want);
  assert.ok(a.size > 500, `${a.size} rules`);
});
