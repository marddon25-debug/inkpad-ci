// Resolve hook for INK's tests of server modules (lib/server/**, app/api/**): what sn-server-hook.mjs does, and
// "next/cache" as plain functions (outside a request the real ones have no cache to write to). Not a *.test.mjs file.
import { load as load0, resolve as resolve0 } from "./sn-server-hook.mjs";
const CACHE = `data:text/javascript,${encodeURIComponent("export const unstable_cache = (f) => f; export const revalidateTag = () => {}; export const revalidatePath = () => {}; export const unstable_noStore = () => {};")}`;
export async function resolve(spec, ctx, next) {
  if (spec === "next/cache") return { url: CACHE, shortCircuit: true };
  // (the bundler finds next/dist files without their ending; node does not)
  if (spec.startsWith("next/") && !spec.endsWith(".js")) return resolve0(`${spec}.js`, ctx, next);
  return resolve0(spec, ctx, next);
}
export const load = load0;
