// STARKPad's own visit counts (owner 2026-12-16: "stats of visitors, users and so on"), the pure half: what a page view
// is stored as, and the owner page's shapes. No third party, no cookie, nothing kept in the visitor's browser.
//
// WHAT IS STORED (lib/server/visits.ts): counts per UTC day (views, visitors, pages, referring sites, countries), and
// two sets of hashes the counts need. Never an IP, a browser name, a full referring address or a wallet address:
//   - a visitor is sha256(this week's random salt + IP bucket + browser name), cut to 64 bits; the week's salt and its
//     hashes are deleted when the next week starts, so nobody can be followed from one week to the next (and "unique
//     visitors in 30 days" is therefore not known);
//   - a wallet is sha256(a random salt + address), cut to 64 bits, kept to tell a new wallet from a returning one.

/** UTC day number, and the week it is in (weeks start Monday 00:00 UTC). */
export const visitDay = (ms: number) => Math.floor(ms / 86_400_000);
export const visitWeek = (day: number) => Math.floor((day - 4) / 7);
export const weekFirstDay = (week: number) => week * 7 + 4;

const BOT = /bot\b|bot\/|crawl|spider|slurp|preview|headless|lighthouse|pingdom|uptime|monitor|curl|wget|python|axios|node-fetch|okhttp|go-http/i;
/** A crawler, a link preview or a script by its own name; no name at all counts as one. */
export const isBotAgent = (ua: string | null | undefined): boolean => !ua || ua.length < 20 || BOT.test(ua);

/** A page as it is counted: the path alone (no query), addresses as ":address". "" = not counted (the owner's pages,
 *  not a path). */
export function countedPage(raw: unknown): string {
  if (typeof raw !== "string" || !raw.startsWith("/") || raw.length > 300) return "";
  const segs = raw.split(/[?#]/)[0].split("/").filter(Boolean).map((s) =>
    /^0x[0-9a-f]{20,}/i.test(s) || /^[1-9A-HJ-NP-Za-km-z]{32,}$/.test(s) ? ":address" : /^[\w.-]{1,40}$/.test(s) ? s.toLowerCase() : ":other");
  if (segs[0] === "owner") return "";
  return `/${segs.slice(0, 5).join("/")}`;
}

const SAME: Record<string, string> = { "t.co": "x.com", "twitter.com": "x.com", "mobile.twitter.com": "x.com", "com.twitter.android": "x.com", "org.telegram.messenger": "t.me", "web.telegram.org": "t.me" };
/** The referring SITE (host only, never the address of the page), "" when there is none or it is this site. */
export function referringSite(raw: unknown, isOwn: (host: string) => boolean): string {
  if (typeof raw !== "string" || !raw || raw.length > 2_000) return "";
  let u: URL;
  try { u = new URL(raw); } catch { return ""; }
  if (!/^(https?|android-app):$/.test(u.protocol)) return "";
  const h = u.hostname.toLowerCase().replace(/^www\./, "");
  if (!/^[a-z0-9.-]{3,80}$/.test(h) || !h.includes(".") || /^[\d.]+$/.test(h) || isOwn(h)) return "";
  return SAME[h] ?? h;
}

/** An address a browser says is connected, in one spelling, or "". */
export function walletKey(raw: unknown): string {
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(raw)) return "";
  const n = BigInt(raw);
  return n > 0n ? "0x" + n.toString(16) : "";
}

export interface Named { name: string; n: number }
export interface VisitDay { day: number; views: number; visitors: number; wallets: number; newWallets: number }
export interface VisitStats {
  /** the first UTC day anything was counted: every figure starts there */
  since: number;
  /** today, the last 7 and the last 30 UTC days (today included) */
  views: Record<string, number>;
  visitorsToday: number;
  visitorsYesterday: number;
  /** unique visitors since Monday (UTC), and how many of them came on two or more days */
  visitorsWeek: number;
  returningWeek: number;
  /** null = last week was not counted */
  visitorsLastWeek: number | null;
  days: VisitDay[];
  /** last 7 days, by views / by arrivals / by daily visitors */
  pages: Named[];
  referrers: Named[];
  countries: Named[];
  wallets: { active: Record<string, number>; fresh: Record<string, number>; total: number };
}
