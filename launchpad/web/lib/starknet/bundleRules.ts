// What a token's own contracts allow a bundle to do, in plain words (2026-12-11, owner: "the bundle available for all
// launchers and all contracts"). The desk works with any Starknet token; what differs per launcher is enforced ON
// CHAIN and is never worked around here: an allowlist window refuses wallets that aren't listed, the launch protection
// of a direct (Pro) launch caps each wallet's holding and each buy, the curve's anti-snipe premium and max buy run
// their windows, a v7 token taxes early buys. The desk shows each one as a note before anything is sent; the server's
// dry run refuses what the chain would refuse.
// Pure (no imports, no network): the desk passes in what /api/starknet/curve?token= and /api/starknet/launches?token=
// returned. Tests: scripts/starknet-bundle-v3.test.mjs.

export type Launcher = "curve" | "direct" | "external";
export type NoteLevel = "block" | "limit" | "info";
export type BundleNote = { level: NoteLevel; text: string };

/** The facts the notes need, already read. Times are unix seconds (chain time where the source gives it). */
export type LaunchFacts = {
  launcher: Launcher;
  /** The contract the token launched on, as a short label ("Curve pad v1", "Fee locker", ...); "-" unknown. */
  contract: string;
  curve?: {
    migrated: boolean;
    createdAt: number;
    launchFeeBps: number; launchFeeWindow: number;
    maxBuyTokens: string; maxBuyWindow: number;
    allowlistWindow: number;
  };
  direct?: {
    /** launch protection (v2 tokens): until (s), the per-wallet holding cap and per-buy cap (raw token units) */
    protection?: { until: number; maxWallet: string; maxTx: string } | null;
    /** v7 anti-snipe buy tax: bps at the public open and its window (s), from the launch's open time `from` */
    snipe?: { bps: number; secs: number; from: number } | null;
    /** the pool's creator tax on buys and sells (bps) */
    taxBps?: number;
    /** a fee-locker launch: STARKPad's platform fee charged on chain on every trade (bps) */
    platformFeeBps?: number | null;
  };
};

const pct = (bps: number) => `${(bps / 100).toFixed(bps % 100 ? (bps % 10 ? 2 : 1) : 0)}%`;
const mins = (s: number) => { const m = Math.ceil(s / 60); return `${m} more min`; };
/** A raw token amount as whole tokens with thousands separators (bigint, no float). */
export function wholeTokens(raw: string | bigint, decimals: number): string {
  let v: bigint;
  try { v = BigInt(raw); } catch { return "-"; }
  if (v < 0n) return "-";
  return (v / 10n ** BigInt(decimals)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** The curve's anti-snipe premium right now (bps), falling linearly to 0 over its window: the pad's own rule
 *  (lib/starknet/curvePad.ts premiumBps), repeated here so this file imports nothing. */
export function premiumNow(bps: number, window: number, createdAt: number, now: number): number {
  if (bps <= 0 || window <= 0 || now >= createdAt + window) return 0;
  const left = createdAt + window - now;
  return Math.floor((bps * left) / window);
}

/** The notes for a bundle on this token, most binding first. `side` narrows them to what a buy or a sell meets. */
export function bundleNotes(f: LaunchFacts, now: number, decimals = 18, side: "buy" | "sell" | "any" = "any"): BundleNote[] {
  const out: BundleNote[] = [];
  const buys = side !== "sell";
  if (f.launcher === "curve" && f.curve) {
    const c = f.curve;
    if (c.migrated) out.push({ level: "info", text: "Graduated: it trades in its locked Ekubo pool now, every wallet in its own transaction." });
    else {
      const allowLeft = c.createdAt + c.allowlistWindow - now;
      if (buys && c.allowlistWindow > 0 && allowLeft > 0) out.push({ level: "block", text: `Allowlist-only for ${mins(allowLeft)}: only wallets on the creator's list can buy. A desk wallet that isn't listed is refused before anything is sent.` });
      const prem = premiumNow(c.launchFeeBps, c.launchFeeWindow, c.createdAt, now);
      if (buys && prem > 0) out.push({ level: "limit", text: `Anti-snipe premium: ${pct(prem)} on every buy right now, falling to 0 in ${mins(c.createdAt + c.launchFeeWindow - now)}. Waiting costs nothing.` });
      const maxLeft = c.createdAt + c.maxBuyWindow - now;
      let cap = 0n;
      try { cap = BigInt(c.maxBuyTokens); } catch { cap = 0n; }
      if (buys && cap > 0n && maxLeft > 0) out.push({ level: "limit", text: `Max buy for ${mins(maxLeft)}: the pad lets each paying wallet buy up to ${wholeTokens(cap, decimals)} tokens. A buy over it is refused before anything is sent.` });
    }
  }
  if (f.launcher === "direct" && f.direct) {
    const d = f.direct;
    const p = d.protection;
    if (buys && p && p.until > now) out.push({ level: "limit", text: `Launch protection for ${mins(p.until - now)}: each wallet may hold at most ${wholeTokens(p.maxWallet, decimals)} tokens and each buy get at most ${wholeTokens(p.maxTx, decimals)}. A buy over that reverts on chain: keep each wallet under it, or wait.` });
    const s = d.snipe;
    if (buys && s && s.bps > 0 && s.secs > 0 && s.from + s.secs > now) {
      const at = premiumNow(s.bps, s.secs, s.from, Math.max(now, s.from));
      out.push({ level: "limit", text: `Anti-snipe buy tax: ${pct(at)} on buys right now, falling to 0 in ${mins(s.from + s.secs - Math.max(now, s.from))}. It is charged by the token itself.` });
    }
    if (d.taxBps && d.taxBps > 0) out.push({ level: "info", text: `This token's pool charges its creator's ${pct(d.taxBps)} tax on buys and sells.` });
    if (d.platformFeeBps && d.platformFeeBps > 0) out.push({ level: "info", text: `STARKPad's ${pct(d.platformFeeBps)} platform fee is charged on chain on every trade of this token, on any app.` });
  }
  if (f.launcher === "external") out.push({ level: "info", text: "Not a STARKPad launch: every wallet trades through the best Ekubo or AVNU route." });
  const rank: Record<NoteLevel, number> = { block: 0, limit: 1, info: 2 };
  return out.sort((a, b) => rank[a.level] - rank[b.level]);
}

/** Curve facts from /api/starknet/curve?token= (null when it isn't a curve launch). */
export function curveFacts(page: unknown, contract: string): LaunchFacts | null {
  const p = page as { launch?: Record<string, unknown>; curve?: { migrated?: unknown } } | null;
  const l = p?.launch;
  if (!l || !p?.curve) return null;
  const n = (x: unknown) => (Number.isFinite(Number(x)) ? Number(x) : 0);
  return {
    launcher: "curve", contract,
    curve: { migrated: p.curve.migrated === true, createdAt: n(l.createdAt), launchFeeBps: n(l.launchFeeBps), launchFeeWindow: n(l.launchFeeWindow), maxBuyTokens: /^\d+$/.test(String(l.maxBuyTokens ?? "")) ? String(l.maxBuyTokens) : "0", maxBuyWindow: n(l.maxBuyWindow), allowlistWindow: n(l.allowlistWindow) },
  };
}

/** Direct-launch facts from /api/starknet/launches?token= ({ launch }); null when there is no STARKPad record. */
export function directFacts(rec: unknown, lockerLabel: (locker: string | undefined, version: number | undefined, feeLocker: boolean) => string): LaunchFacts | null {
  const l = (rec as { launch?: Record<string, unknown> | null } | null)?.launch;
  if (!l) return null;
  const prot = l.protection as { until?: unknown; maxWallet?: unknown; maxTx?: unknown } | undefined;
  const snipe = l.snipe as { bps?: unknown; secs?: unknown } | undefined;
  // createdAt is stored in ms on launch records
  const created = Number(l.createdAt) > 1e12 ? Math.floor(Number(l.createdAt) / 1000) : Number(l.createdAt) || 0;
  const until = Number(prot?.until) > 1e12 ? Math.floor(Number(prot?.until) / 1000) : Number(prot?.until) || 0;
  return {
    launcher: "direct",
    contract: lockerLabel(typeof l.locker === "string" ? l.locker : undefined, Number(l.version) || undefined, l.feeLocker === true),
    direct: {
      protection: prot && until > 0 && /^\d+$/.test(String(prot.maxWallet ?? "")) && /^\d+$/.test(String(prot.maxTx ?? "")) ? { until, maxWallet: String(prot.maxWallet), maxTx: String(prot.maxTx) } : null,
      snipe: snipe && Number(snipe.bps) > 0 && Number(snipe.secs) > 0 ? { bps: Number(snipe.bps), secs: Number(snipe.secs), from: created } : null,
      taxBps: Number(l.taxBps) || 0,
      platformFeeBps: l.feeLocker === true && Number(l.platformFeeBps) > 0 ? Number(l.platformFeeBps) : null,
    },
  };
}
