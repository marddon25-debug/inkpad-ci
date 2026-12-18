// "This door serves this site's pages only" - the check /api/arc/rpc has made since the 2026-10-24 audit, shared so
// the other browser RPC doors (/api/sol-rpc, /api/starknet/rpc) stop being free public RPCs on our keyed upstreams
// (audit 2026-11-02 SEC-1: both answered a bare curl with no Origin).
// Same-origin by HOST, not by the origin Next rebuilds from req.url: behind a proxy that drops the scheme (or a dev
// server bound to 127.0.0.1 while the page says localhost) the two disagree.

/** null when the request comes from one of this site's pages, else the reason to refuse it (answer 403). */
export function notFromThisSite(req: Request, siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? ""): string | null {
  const origin = req.headers.get("origin");
  if (origin) {
    let host = "";
    try { host = new URL(origin).host; } catch { return "Cross-origin RPC requests are unavailable."; }
    const self = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? new URL(req.url).host;
    let siteHost = ""; try { siteHost = siteUrl.trim() ? new URL(siteUrl.trim()).host : ""; } catch { siteHost = ""; }
    return host === self || host === siteHost ? null : "Cross-origin RPC requests are unavailable.";
  }
  // No Origin: a browser always sends one on a POST, so this is a script; same-origin browser GETs still pass.
  return req.headers.get("sec-fetch-site") === "same-origin" ? null : "This RPC serves this site's pages only.";
}
