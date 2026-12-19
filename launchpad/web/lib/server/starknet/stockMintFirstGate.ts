// STARKStock instant buy ("mint-first"): may THIS buy be instant, and at what firm price? On injected deps (live:
// stockMintFirstLive.ts; tests: scripts/stock-mint-first-gate.test.mjs). The rule, as everywhere on the stock path:
// anything unread is a refusal, and a refusal is never an error for the buyer: the buy simply takes the standard path
// (lane "standard"), unchanged. Route B's own new-order rule (newOrdersProblem("buy"): the watchdog hold, the keeper
// heartbeat, validator freshness with FRESH_SIGN_GRACE_MS) is passed in as `gate` and used exactly as it is.
import { MF, firmQuote, sharesUsd6, type FirmQuote, type MintFirstVault, type VaultView } from "../../starknet/stockMintFirst";

export interface GateDeps {
  now(): number;
  /** STARKNET_STOCK_MINT_FIRST === "1" and the config parsed. */
  flagOn(): boolean;
  vaultFor(ticker: string): MintFirstVault | null;
  /** route B's newOrdersProblem("buy", liveOrderGate(...)), unchanged: null = open. */
  gate(): Promise<string | null>;
  /** null = the market is open for an instant buy; else why not (US session, near the close). */
  marketProblem(): string | null;
  price(v: MintFirstVault): Promise<{ px6: bigint; at: number } | null>;
  view(v: MintFirstVault): Promise<VaultView | null>;
  /** the minter the config pins (the vault's on-chain minter must equal it) */
  minter(): string;
  /** USDC value of unbacked supply over EVERY vault, at live prices; null = unread. */
  totalUnbackedUsd6(): Promise<bigint | null>;
  /** age (ms) of the oldest early mint whose backing has not landed; 0 = none; null = unread. */
  oldestOpenMs(): Promise<number | null>;
  /** this process may mint (minter role, key present, kill switch off) */
  canMint(): boolean;
}

export type GateResult =
  | { ok: true; quote: FirmQuote & { ticker: string; vault: string; expiresAt: number } }
  | { ok: false; lane: "standard"; reason: string };

const no = (reason: string): GateResult => ({ ok: false, lane: "standard", reason });

export async function instantGate(d: GateDeps, req: { ticker: string; usdcIn6: bigint; feeBps: number }): Promise<GateResult> {
  if (!d.flagOn()) return no("off");
  const v = d.vaultFor(req.ticker);
  if (!v) return no("no instant vault for this stock");
  if (!d.canMint()) return no("minter unavailable");
  if (req.usdcIn6 < MF.minOrderUsd6) return no("under the instant minimum");
  if (req.usdcIn6 > MF.orderCapUsd6) return no("over the instant limit");
  const g = await d.gate().catch(() => "gate unread");
  if (g) return no(g);
  const m = d.marketProblem();
  if (m) return no(m);
  const now = d.now();
  const p = await d.price(v).catch(() => null);
  if (!p || p.px6 <= 0n || now - p.at > MF.priceMaxAgeMs || p.at > now + 5_000) return no("no fresh price");
  const view = await d.view(v).catch(() => null);
  if (!view) return no("vault unread");
  if (view.paused) return no("instant paused");
  if (BigInt(view.minter) !== BigInt(d.minter())) return no("vault minter is not ours");
  if (view.unbacked > 0n && view.unbackedSince > 0 && now / 1000 - view.unbackedSince > MF.vaultMaxAgeS - MF.serverAgeMarginS) return no("backing is late");
  const oldest = await d.oldestOpenMs().catch(() => null);
  if (oldest === null) return no("ledger unread");
  if (oldest > MF.maxEarlyAgeMs) return no("backing is late");
  let q: FirmQuote;
  try { q = firmQuote({ usdcIn6: req.usdcIn6, feeBps: req.feeBps, livePx6: p.px6, decimals: v.decimals }); } catch (e) { return no((e as Error).message); }
  if (q.shares <= 0n) return no("too small");
  if (q.shares > view.room) return no("instant room used up");
  const total = await d.totalUnbackedUsd6().catch(() => null);
  if (total === null) return no("unbacked total unread");
  if (total + sharesUsd6(q.shares, p.px6, v.decimals) > MF.totalCapUsd6) return no("instant room used up");
  return { ok: true, quote: { ...q, ticker: v.ticker, vault: v.vault, expiresAt: now + MF.quoteTtlMs } };
}
