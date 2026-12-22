// The files INK Launcher's stylesheet is made from (tailwind.config.ts): its own routes, the root layout, and everything
// they import, at any depth. The shared app's other pages are never served on INK's site (proxy.ts), and their rules
// nearly doubled the sheet that every visitor downloads. Read at build time only, never in the browser.
import fs from "node:fs";
import path from "node:path";

const TRY = ["", ".tsx", ".ts", ".jsx", ".js", ".mjs", "/index.tsx", "/index.ts"];
const isFile = (f: string) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
const under = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => { const f = path.join(dir, d.name); return d.isDirectory() ? under(f) : /\.tsx?$/.test(d.name) ? [f] : []; });

/** The file an import names, for this app's own files ("@/..." and relative); undefined for a package. */
export function inkResolve(root: string, from: string, spec: string): string | undefined {
  const base = spec.startsWith("@/") ? path.join(root, spec.slice(2)) : spec.startsWith(".") ? path.resolve(path.dirname(from), spec) : "";
  return base ? TRY.map((e) => base + e).find(isFile) : undefined;
}

/** Where INK's pages start: the root layout and error pages, and every route under app/(inkpad). */
export const inkEntries = (root: string): string[] => {
  const app = path.join(root, "app");
  return [...fs.readdirSync(app).filter((n) => /\.tsx?$/.test(n)).map((n) => path.join(app, n)), ...under(path.join(app, "(inkpad)"))];
};

export function inkCssFiles(root: string = process.cwd()): string[] {
  const todo = inkEntries(root), seen = new Set<string>();
  while (todo.length) {
    const f = todo.pop() as string;
    if (seen.has(f)) continue;
    seen.add(f);
    if (!/\.(tsx?|jsx?|mjs)$/.test(f)) continue;
    for (const m of fs.readFileSync(f, "utf8").matchAll(/(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']([^"']+)["']/g)) { const to = inkResolve(root, f, m[1]); if (to) todo.push(to); }
  }
  // (the same two folders the shared list reads)
  return [...seen].filter((f) => /\.tsx?$/.test(f) && /^(app|components)\//.test(path.relative(root, f)));
}

/** The same list as Tailwind takes it. INK's routes go in as one pattern: named one by one, a folder like "[address]" is
 *  read as a set of letters and its files are silently left out (scripts/inkpad-css.test.mjs compiles both sheets). */
export const inkCssGlobs = (root: string = process.cwd()): string[] =>
  ["./app/*.{ts,tsx}", "./app/(inkpad)/**/*.{ts,tsx}", ...inkCssFiles(root).map((f) => path.relative(root, f)).filter((f) => f.startsWith("components/")).sort().map((f) => `./${f}`)];
