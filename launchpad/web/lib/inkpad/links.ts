// A token's links: what the launch form takes, and what its page may show under an X or a Telegram sign. They are written once,
// at the launch, and stay. Pure and client-safe, no imports. Tested in scripts/inkpad-launchfix.test.mjs.

export type InkLinkKind = "website" | "twitter" | "telegram";
/** The longest link that is kept with a token. */
export const INK_LINK_MAX = 200;
/** A sign leads where it says it does. */
const LEADS: Record<string, readonly string[]> = { twitter: ["x.com", "twitter.com"], telegram: ["t.me", "telegram.me"] };

/** Whether a whole link may be shown as this kind: http(s), short enough to be kept whole, and under a sign only to that sign's
 *  own site. */
export function inkLinkOk(kind: string, url: string): boolean {
  if (url.length > INK_LINK_MAX || !/^https?:\/\//i.test(url)) return false;
  try {
    const u = new URL(url), own = LEADS[kind];
    if (u.username || u.password) return false; // ("x.com@other.example" opens other.example)
    return own ? !u.port && own.includes(u.hostname.replace(/^(?:www|mobile|m)\./, "")) : u.hostname.includes(".");
  } catch { return false; }
}
