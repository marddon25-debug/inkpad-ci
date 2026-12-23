// How inkpad-launchfix.test.mjs loads the app: the real modules of the web folder it is given (.tsx compiled on the way), with the
// stand-ins of inkpad-launchfix-world.mjs in place of React, wagmi, the keys, and a few parts that belong to other pages.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

let web = "", stubs = new Set(), plain = {}, world = "", ts = null, code = null;
export function initialize(d) { code = d.code; web = d.web; stubs = new Set(d.stubs); plain = d.plain; world = d.world; }

export async function resolve(spec, ctx, next) {
  const inApp = !!ctx.parentURL && !ctx.parentURL.includes("/node_modules/");
  if (inApp && plain[spec]) return { url: `data:text/javascript,${encodeURIComponent(plain[spec])}`, shortCircuit: true };
  if (inApp && stubs.has(spec) && ctx.parentURL !== world) return { url: world, shortCircuit: true };
  // (a page opened as "file.tsx?late" fetches the code that sends when `code` says it is there)
  if (ctx.parentURL?.endsWith("?late")) {
    if (spec === "@/lib/client/tradeConsts") return { url: `${pathToFileURL(path.join(web, "lib/client/tradeConsts.ts")).href}?late`, shortCircuit: true, format: "module-typescript" };
    if (spec === "@/lib/client/exec" && ctx.parentURL.includes("tradeConsts")) {
      while (code[0] === 1) await new Promise((r) => setTimeout(r, 5));
      if (code[0] === 2) throw new Error("Failed to fetch dynamically imported module");
    }
  }
  const s = spec.startsWith("@/") ? pathToFileURL(path.join(web, spec.slice(2))).href : spec;
  if (inApp && /^(\.\.?\/|file:)/.test(s)) {
    const url = new URL(s, ctx.parentURL), file = fileURLToPath(url);
    if (file.endsWith(".json")) return { url: url.href, shortCircuit: true, format: "json", importAttributes: { type: "json" } };
    for (const ext of ["", ".ts", ".tsx", "/index.ts"]) {
      if (!/\.tsx?$/.test(file + ext) || !existsSync(file + ext)) continue;
      if (!url.search && stubs.has(`@/${path.relative(web, file + ext).replace(/\.tsx?$/, "")}`)) return { url: world, shortCircuit: true };
      return { url: pathToFileURL(file + ext).href + url.search, shortCircuit: true, format: (file + ext).endsWith(".tsx") ? "module" : "module-typescript" };
    }
    return next(url.href, ctx);
  }
  // (packages come from this checkout, whichever web folder is looked at)
  return next(/^next\/.*(?<!\.js)$/.test(s) ? `${s}.js` : s, inApp && !/^(node|data|file):/.test(s) ? { ...ctx, parentURL: import.meta.url } : ctx);
}

export async function load(url, ctx, next) {
  const file = url.split("?")[0];
  if (!file.startsWith("file:") || !file.endsWith(".tsx")) return next(url, ctx);
  ts ??= createRequire(import.meta.url)("typescript");
  const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(file), "utf8"), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, verbatimModuleSyntax: false, isolatedModules: true } });
  return { format: "module", source: outputText, shortCircuit: true };
}
