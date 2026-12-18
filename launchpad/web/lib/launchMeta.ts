// Launch metadata in the shape token indexers read (pure; shared by the create page and tests).
//
// Our own pages read `description`, `socials`, `logo` (a tiny on-chain data: image) and friends.
// Indexers (the relay pump.fun uses for EVM tokens, Codex/Defined, wallets) read the common
// token-metadata keys instead: top-level `name`, `symbol`, `image` as an https URL, and
// `website` / `twitter` / `telegram` / `discord`. Measured on $UNIPAD (2026-11-02): pump.fun took
// `description` and dropped the nested socials and the data: logo. So every launch also writes
// those standard keys, beside ours, and our readers keep working unchanged.

const https = (v: unknown): string => (typeof v === "string" && /^https:\/\/[^\s"<>]+$/i.test(v.trim()) && v.length <= 300 ? v.trim() : "");

export function withStandardMeta(
  meta: Record<string, unknown>,
  t: { name: string; symbol: string; image?: string },
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...meta, name: t.name, symbol: t.symbol };
  const image = https(t.image);
  if (image) out.image = image;
  const soc = (meta.socials ?? {}) as Record<string, unknown>;
  for (const k of ["website", "twitter", "telegram", "discord"] as const) {
    const v = https(soc[k]);
    if (v) out[k] = v;
  }
  const site = https(soc.website) || https(meta.utilityUrl);
  if (site) out.external_url = site;
  return out;
}
