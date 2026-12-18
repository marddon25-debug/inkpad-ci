// STARKPad launch form: the checks a visitor sees WHILE typing, before any wallet is connected, and the plain-language
// copy for them (AUDIT-2026-12-07-launch-ux.md, P1-2). Pure and client-safe: the server (lib/server/starknet/launch.ts)
// stays the authority and runs its own checks; these only say early, in plain words, what it would refuse.

export const NAME_MAX = 32;
export const TICKER_MAX = 11;
export const SUPPLY_MIN = 1_000;
export const SUPPLY_MAX = 1_000_000_000_000_000; // 1e15, the server's bound (and safely under 2^53)
export const START_MAX_USD = 1_000_000_000;

export const COPY = {
  name: "Use up to 32 plain letters, numbers or spaces for the name.",
  ticker: "Ticker: up to 11 letters or numbers, no spaces.",
  supply: "Supply must be between 1,000 and 1,000,000,000,000,000.",
  startMin: (minUsd: number) => `Starting price must be at least $${minUsd.toLocaleString("en-US")}.`,
  startMax: "Starting price can be at most $1,000,000,000.",
  firstBuy: (pct: number, max: string, symbol: string) => `That buys more than ${pct}% of supply. The most you can buy now is about ${max} ${symbol}.`,
  teamOver: (sum: number, outside: number) => `Team wallets add up to ${sum}%, but only ${outside}% is outside the pool. Lower a share or pool less.`,
  wallet: (n: number) => `Wallet ${n} isn't a valid Starknet address.`,
  feeWallet: "The wallet for your fees isn't a valid Starknet address.",
  /** the server refuses a name or ticker that reads like a protected one (lib/starknet/tokenSearch.ts protectedLookalike) */
  lookalike: (t: string) => `This reads like $${t}, a ticker STARKPad protects. Pick another name and ticker.`,
  needName: "Add a name and ticker to launch",
  connect: "Connect wallet to launch",
  connectSub: "Argent or Braavos. Nothing is sent until you confirm.",
  /** curve launch: the allowlist window, typed in minutes (the server takes 1-3600 s) */
  allowMinutes: "Allowlist window: 1 to 60 minutes",
} as const;

/** Curve launch allowlist window, in whole minutes (the pad's 1..3600 s: lib/server/starknet/curve.ts planCurveLaunch). */
export const ALLOWLIST_MINUTES_MAX = 60;

/** The curve launch form's allowlist minutes, checked before the request (in minutes, the box's unit): 1 to 60 while the
 *  allowlist has wallets; nothing is asked without an allowlist (the window is then not sent). */
export function allowlistMinutesError(minutes: string, listed: boolean): string {
  if (!listed) return "";
  const s = String(minutes ?? "").trim();
  const n = /^\d+$/.test(s) ? Number(s) : NaN;
  return n >= 1 && n <= ALLOWLIST_MINUTES_MAX ? "" : COPY.allowMinutes;
}

/** The allowlist minutes box on blur: digits clamped to 1..60; an empty box goes back to `fallback`. */
export function clampAllowlistMinutes(minutes: string, fallback = "10"): string {
  const s = String(minutes ?? "").replace(/\D/g, "");
  if (!s) return fallback;
  return String(Math.min(ALLOWLIST_MINUTES_MAX, Math.max(1, Number(s))));
}

/** Name: printable ASCII, no angle brackets, 1-32 (empty is "not yet", not an error). */
export function nameError(name: string): string {
  if (!name) return "";
  return name.length > NAME_MAX || !/^[\x20-\x7e]+$/.test(name) || /[<>]/.test(name) || !name.trim() ? COPY.name : "";
}

/** Ticker: 1-11 letters or digits (the input upper-cases it). */
export function tickerError(symbol: string): string {
  if (!symbol) return "";
  return /^[A-Za-z0-9]{1,11}$/.test(symbol) ? "" : COPY.ticker;
}

/** Supply as typed (digits): a whole number from 1,000 to 1e15. Checked on the string, so a 30-digit entry is
 *  refused instead of rounding through a JS number. */
export function supplyError(supply: string): string {
  const s = supply.trim();
  if (!/^\d+$/.test(s)) return COPY.supply;
  const v = BigInt(s);
  return v < BigInt(SUPPLY_MIN) || v > BigInt(SUPPLY_MAX) ? COPY.supply : "";
}

/** Custom starting price (USD market cap at opening). */
export function startCapError(capUsd: string, minUsd: number): string {
  const v = Number(capUsd);
  if (!capUsd.trim() || !Number.isFinite(v) || v < minUsd) return COPY.startMin(minUsd);
  return v > START_MAX_USD ? COPY.startMax : "";
}

/** A number written for an input: rounded DOWN to 4 significant digits (never over a cap). */
export function floorSig(v: number, sig = 4): string {
  if (!(v > 0) || !Number.isFinite(v)) return "0";
  const dp = Math.max(0, Math.min(18, sig - 1 - Math.floor(Math.log10(v))));
  const f = Math.floor(v * 10 ** dp) / 10 ** dp;
  return f.toFixed(dp);
}

/**
 * Direct pool, fresh single-sided pool from the opening price: the share of the TOTAL supply a first buy gets, and the
 * largest first buy under the cap. Same closed form as lib/starknet/curve.ts: buying q (pair units, after the pool fee)
 * sells q / (V0 + q) of the pooled supply, V0 = the opening cap in pair units x pooled share.
 *
 * `appFeeBps` is the app fee taken out of the typed amount (as the server does); `poolFee` a fraction (0.02 = 2%).
 * `margin` keeps the suggested maximum a little under the cap (the server checks the exact pool math).
 */
export function firstBuyMath(p: { capQuote: number; pooledPct: number; poolFee: number; appFeeBps: number; maxPct: number; margin?: number }) {
  const v0 = p.capQuote * (p.pooledPct / 100);
  const keep = (1 - p.poolFee) * (1 - p.appFeeBps / 10_000);
  /** % of the total supply a typed amount gets. */
  const pctOf = (typed: number) => {
    if (!(typed > 0) || !(v0 > 0)) return 0;
    const q = typed * keep;
    return (q / (v0 + q)) * p.pooledPct;
  };
  // q/(v0+q) * pooled <= maxPct  =>  q <= v0 * r / (1 - r), r = maxPct / pooled
  const r = p.maxPct / p.pooledPct;
  const maxTyped = r >= 1 || !(v0 > 0) ? Infinity : ((v0 * r) / (1 - r) / keep) * (1 - (p.margin ?? 0.01));
  return { pctOf, maxTyped };
}

/** Server refusals and wallet errors, said plainly. Unknown text is passed through, never hidden. */
export function humanizeLaunchError(raw: string): string {
  const m = String(raw ?? "").trim();
  if (!m) return "";
  if (/^name:/i.test(m)) return COPY.name;
  if (/^symbol:/i.test(m)) return COPY.ticker;
  if (/^supply:/i.test(m)) return COPY.supply;
  if (/^slow down$/i.test(m) || /\b429\b/.test(m)) return "Too many tries. Wait a minute and try again.";
  if (/reload the page/i.test(m)) return "STARKPad was just updated. Reload to continue.";
  const ob = /^opening buy: at most (\d+(?:\.\d+)?)% of the supply - about ([\d.]+) (\w+)/i.exec(m);
  if (ob) return COPY.firstBuy(Number(ob[1]), ob[2], ob[3]);
  const cf = /^Check failed: (.*)$/i.exec(m);
  if (cf) {
    const why = cf[1] && cf[1] !== "unknown reason" ? cf[1] : "the dry run didn't say why";
    if (/balance|insufficient|exceeds/i.test(why)) return "Not enough funds for the first buy and network fee. Nothing was sent.";
    return `This launch would fail on Starknet: ${why}. Nothing was sent.`;
  }
  return m;
}

/** Share text and links for the success screen. */
export function shareLinks(p: { pageUrl: string; token: string; symbol: string }) {
  const link = `${p.pageUrl}?token=${p.token}`;
  const text = `$${p.symbol} is live on STARKPad`;
  return { link, x: `https://x.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(link)}`, telegram: `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}` };
}
