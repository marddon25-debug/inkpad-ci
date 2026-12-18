/**
 * A Node ESM loader that makes `web/`'s BROWSER modules importable in plain node, without
 * copying, patching or re-typing a single line of them.
 *
 * Three rules, and nothing else:
 *   1. `@/x` resolves the way `web/tsconfig.json` says it does (paths -> ./*).
 *   2. `.ts` / `.tsx` are transpiled by SUCRASE - the app's own transpiler, a Next
 *      dependency already in web/node_modules - with the ESM import syntax LEFT ALONE, so
 *      `wagmi` (ESM-only, no CJS build) still loads as itself.
 *   3. `.json` becomes a module with a default export, so `import base from "./x.json"`
 *      works without an import attribute the app does not write.
 * Plus one stub: `server-only` is a Next BUILD marker with no runtime meaning here.
 *
 * WHY A LOADER AND NOT A STAGED COPY. `script/prove-write-path.mjs` stages the server
 * modules into a temp dir and compiles them with tsc; that works because those modules are
 * CJS-friendly. `lib/client/exec.ts` imports `wagmi/actions`, and wagmi 3 publishes ESM
 * only - so the app's client half can only be driven from a real ESM graph. Loading the
 * app's own files in place also removes the one risk a staged copy carries: that the thing
 * proved is the copy.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve as resolvePath } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolvePath(HERE, "../../../web");
const require = createRequire(`${WEB}/package.json`);
const { transform } = require("sucrase");

const tsconfig = JSON.parse(readFileSync(`${WEB}/tsconfig.json`, "utf8"));
const aliasTarget = tsconfig.compilerOptions?.paths?.["@/*"]?.[0] ?? "./*";
const ALIAS_ROOT = resolvePath(WEB, aliasTarget.replace(/\/\*$/, ""));

const EMPTY = "data:text/javascript,export%20default%20%7B%7D";
const EXTS = ["", ".ts", ".tsx", ".js", ".jsx", ".json", "/index.ts", "/index.tsx", "/index.js"];

/**
 * ONE-LINE SOURCE PATCHES, DECLARED BY THE HARNESS AND VERIFIED HERE.
 *
 * `APP_LOADER_PATCHES` names a JSON file of `{file, find, replace}`. Each `find` MUST occur
 * exactly once in that file or the loader throws - so a patch cannot silently miss (which
 * would leave the harness proving the unpatched code while its output claimed otherwise),
 * and it cannot silently over-apply either. A harness that uses this has to PRINT what it
 * patched: the substitution is a claim about a bug, and an unprinted one is a lie.
 *
 * Nothing is written to disk. `web/` is never modified.
 */
const PATCHES = process.env.APP_LOADER_PATCHES ? JSON.parse(readFileSync(process.env.APP_LOADER_PATCHES, "utf8")) : [];

function applyPatches(p, code) {
  for (const patch of PATCHES) {
    if (resolvePath(WEB, patch.file) !== p) continue;
    const n = code.split(patch.find).length - 1;
    if (n !== 1) throw new Error(`app-loader: patch for ${patch.file} matched ${n} times, expected exactly 1`);
    code = code.replace(patch.find, patch.replace);
  }
  return code;
}

/** The first of `p`+ext that exists on disk, or null. Mirrors what the bundler does. */
function firstExisting(p) {
  for (const e of EXTS) {
    const c = p + e;
    if (existsSync(c) && !c.endsWith("/")) return c;
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: EMPTY, shortCircuit: true };

  if (specifier.startsWith("@/")) {
    const hit = firstExisting(resolvePath(ALIAS_ROOT, specifier.slice(2)));
    if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true };
  }
  // Relative imports FROM an app source file: the app writes them extensionless.
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
    const parent = fileURLToPath(context.parentURL);
    if (/\.(ts|tsx)$/.test(parent)) {
      const hit = firstExisting(resolvePath(dirname(parent), specifier));
      if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true };
    }
  }
  try {
    return await nextResolve(specifier, context);
  } catch (e) {
    // A BARE specifier asked for by the HARNESS, which lives outside web/. `viem`, `wagmi`
    // and `sucrase` are the app's dependencies, so resolve them the way the app would -
    // from web/'s own node_modules, i.e. the exact copies the app ships. Never a fallback
    // for app code: everything under web/ already resolves on the first try.
    if (e?.code === "ERR_MODULE_NOT_FOUND" && !specifier.startsWith(".") && !specifier.startsWith("file:")) {
      return nextResolve(specifier, { ...context, parentURL: pathToFileURL(`${WEB}/package.json`).href });
    }
    throw e;
  }
}

export async function load(url, context, nextLoad) {
  if (url.startsWith("file:")) {
    const p = fileURLToPath(url);
    if (/\.(ts|tsx)$/.test(p)) {
      // `imports` is deliberately NOT in the transform list: leaving the ESM import/export
      // syntax intact is what lets `wagmi` (ESM-only) resolve as a real module.
      const { code } = transform(applyPatches(p, readFileSync(p, "utf8")), {
        transforms: ["typescript", "jsx"],
        jsxRuntime: "automatic",
        filePath: p,
      });
      return { format: "module", source: code, shortCircuit: true };
    }
    if (p.endsWith(".json")) {
      return { format: "module", source: `export default ${readFileSync(p, "utf8")};`, shortCircuit: true };
    }
  }
  return nextLoad(url, context);
}
