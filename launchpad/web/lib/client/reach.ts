// Ask "is this utility link actually serving" from the USER'S browser and IP, not our
// datacenter. Cloudflare/WAF-fronted dApps routinely 403 a server probe from a cloud IP while
// serving every real visitor - that gap is what printed "offline" on a live product. A no-cors
// GET RESOLVES for any HTTP answer and only REJECTS on a true network failure (DNS, refused,
// timeout, TLS), which is exactly the reachability question. The response is opaque, so this is
// only ever used to RESCUE a server "none" - never to overturn a server "down" (a real 404/5xx).
const cache = new Map<string, { up: boolean; at: number }>();

export async function clientReachable(url: string, timeoutMs = 6000): Promise<boolean> {
  if (typeof window === "undefined") return false;
  if (!/^https?:\/\//i.test(url)) return false;
  // An http link probed from an https page is mixed-content blocked and would read as down,
  // though the server can still reach it - so don't let a browser-only limit publish a verdict.
  if (location.protocol === "https:" && /^http:\/\//i.test(url)) return false;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < 120_000) return hit.up;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  let up = false;
  try {
    await fetch(url, { mode: "no-cors", redirect: "follow", cache: "no-store", credentials: "omit", signal: ctrl.signal });
    up = true;
  } catch {
    up = false;
  } finally {
    clearTimeout(t);
  }
  cache.set(url, { up, at: Date.now() });
  if (cache.size > 200) cache.delete(cache.keys().next().value as string);
  return up;
}
