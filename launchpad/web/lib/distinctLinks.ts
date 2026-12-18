// The token page's link row shows each distinct destination once. A token's stored info can carry the same link
// twice (the same X profile under "twitter" and "x", or with and without "www." / a trailing slash); the stored
// data is left as it is, only the row is filtered. Pure, no imports, so node's test runner can load it.

/** A URL reduced to what makes it the same destination: no scheme, no "www.", lower-case host, twitter.com = x.com,
 *  no trailing slash, no fragment. The path keeps its case (paths can be case-sensitive), except on x.com where
 *  handles are not. "" for an empty or unusable value. */
export function normalizeLinkUrl(url: string): string {
  const raw = (url ?? "").trim();
  if (!raw) return "";
  const noScheme = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/#.*$/, "");
  const cut = noScheme.search(/[/?]/);
  let host = (cut === -1 ? noScheme : noScheme.slice(0, cut)).toLowerCase().replace(/^www\./, "");
  let rest = cut === -1 ? "" : noScheme.slice(cut);
  if (host === "twitter.com" || host === "mobile.twitter.com" || host === "mobile.x.com") host = "x.com";
  rest = rest.replace(/\/+$/, "").replace(/\/+(?=\?)/, "");
  if (host === "x.com" || host === "t.me") rest = rest.toLowerCase();
  return host + rest;
}

/** `links` without repeats (first one wins), and without any link already shown elsewhere in the row (`shown`). */
export function distinctLinks<T extends { url: string }>(links: readonly T[], shown: readonly string[] = []): T[] {
  const seen = new Set(shown.map(normalizeLinkUrl).filter(Boolean));
  const out: T[] = [];
  for (const l of links) {
    const k = normalizeLinkUrl(l.url);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(l);
  }
  return out;
}
