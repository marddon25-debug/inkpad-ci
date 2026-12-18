// Resolver hook that lets `node --test` import the app's REAL .ts modules by their in-app
// specifiers ("@/lib/chains", "./externalVenues"), instead of re-stating them as virtual
// stubs. A stub can only ever agree with itself: the false "bonding curve: launcher not
// deployed on Arc" string that this unblocked testing for lived in the real chain table,
// and no amount of mocking would have caught it.
//
// Node's type stripping handles the TypeScript; the two things it will not do on its own
// are extensionless specifiers and JSON without an import attribute, so that is all this adds.
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function resolve(spec, ctx, next) {
  let s = spec;
  if (s.startsWith("@/")) s = pathToFileURL(path.join(ROOT, s.slice(2))).href;
  if (s.startsWith("./") || s.startsWith("../") || s.startsWith("file://")) {
    const base = s.startsWith("file://") ? s : new URL(s, ctx.parentURL).href;
    const p = fileURLToPath(base);
    if (p.endsWith(".json")) {
      return { url: base, shortCircuit: true, format: "json", importAttributes: { type: "json" } };
    }
    for (const ext of [".ts", ".tsx", "/index.ts"]) {
      if (existsSync(p + ext)) {
        return { url: pathToFileURL(p + ext).href, shortCircuit: true, format: "module-typescript" };
      }
    }
    return next(base, ctx);
  }
  return next(spec, ctx);
}
