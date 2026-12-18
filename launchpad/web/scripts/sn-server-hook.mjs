// Resolve hook for tests that import server modules (lib/server/**): "server-only" becomes an empty
// module, "@/x" and extensionless relative imports resolve to their .ts/.tsx/.json files, JSON loads as
// JSON. Not a *.test.mjs file; a test runs it in a child process (node --import) so nothing leaks.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const WEB = fileURLToPath(new URL("../", import.meta.url));
export async function resolve(spec, ctx, next) {
  if (spec === "server-only") return { url: "data:text/javascript,export{}", shortCircuit: true };
  if (spec === "next/server") return next("next/server.js", ctx);
  if (spec.startsWith("@/")) for (const ext of [".ts", ".tsx", "/index.ts", ""]) { const p = WEB + spec.slice(2) + ext; if (existsSync(p) && (ext || /\.\w+$/.test(p))) return { url: "file://" + p, shortCircuit: true }; }
  if ((spec.startsWith("./") || spec.startsWith("../")) && ctx.parentURL?.startsWith("file://" + WEB)) {
    const base = new URL(spec, ctx.parentURL), p = fileURLToPath(base);
    if (!existsSync(p) || !/\.\w+$/.test(p)) for (const ext of [".ts", ".tsx", ".json"]) if (existsSync(p + ext)) return { url: base.href + ext, shortCircuit: true };
  }
  return next(spec, ctx);
}
export async function load(url, ctx, next) {
  if (url.endsWith(".json")) return { format: "json", source: readFileSync(fileURLToPath(url), "utf8"), shortCircuit: true };
  return next(url, ctx);
}
