import { getAddress } from "viem";
import { getAccount, signMessage } from "wagmi/actions";
import { bundleAttestMessage } from "@/lib/referralFee";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { referralOwnerMessage } from "@/lib/referralTrade";
import { encodeRef } from "@/lib/referralCode";
import { siteNameFor } from "@/lib/site";

// Client side of the referral program. A visitor arriving via ?ref=<addr> has that
// referrer stored first-touch in localStorage; every trade they make through the UI is
// reported so the referrer accrues 0.1% of the volume. All off-chain → zero extra gas.
const REF_KEY = "0xvault.ref";
const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);

/** Sign (once, cached) the trader→referrer binding so the server can prove the TRADER chose
 *  this referrer - otherwise anyone could bind a stranger using the stranger's public tx. */
async function bindSig(trader: string, ref: string): Promise<string> {
  const key = `0xvault.refsig.${trader.toLowerCase()}.${ref.toLowerCase()}`;
  try {
    const cached = localStorage.getItem(key);
    if (cached) return cached;
  } catch { /* ignore */ }
  // The prompt names the site the person is on (INK Launcher on INK Launcher); the server accepts either label.
  const label = siteNameFor(window.location.host, window.location.pathname) === "INK Launcher" ? "INK Launcher" : "0xvault.fun";
  const message = `${label} referral\ntrader: ${getAddress(trader)}\nreferrer: ${getAddress(ref)}`;
  const sig = await signMessage(wagmiConfig, { message });
  try { localStorage.setItem(key, sig); } catch { /* ignore */ }
  return sig;
}

/** Read ?ref= from the URL, store it first-touch, and strip it from the address bar. */
export function captureRef(): void {
  try {
    const p = new URLSearchParams(window.location.search);
    const ref = p.get("ref");
    if (ref && isAddr(ref)) {
      if (!localStorage.getItem(REF_KEY)) localStorage.setItem(REF_KEY, ref.toLowerCase());
      // clean the URL so the ref doesn't linger / get re-shared
      p.delete("ref");
      const qs = p.toString();
      window.history.replaceState({}, "", window.location.pathname + (qs ? `?${qs}` : "") + window.location.hash);
    }
  } catch {
    /* ignore */
  }
}

export function getRef(): string {
  try {
    return localStorage.getItem(REF_KEY) || "";
  } catch {
    return "";
  }
}

/**
 * Bind the connected wallet to its first-touch referrer, ONCE, on connect - the shared, non-panel
 * binding path (mounted app-wide in components/BindReferral.tsx, NOT in any trade panel). The
 * server needs the TRADER's signature to bind (so a stranger's public tx can never bind a victim),
 * so this prompts a single signature the first time a referred wallet connects, then caches the
 * outcome and never asks again for that (trader, referrer) pair. A decline is fine: the binding
 * still happens later from the trade report, which signs the same message. Fire-and-forget.
 */
export async function bindReferrer(trader: string): Promise<void> {
  const ref = getRef();
  if (!ref || !isAddr(trader) || ref.toLowerCase() === trader.toLowerCase()) return;
  const attemptKey = `0xvault.refbind.${trader.toLowerCase()}.${ref.toLowerCase()}`;
  try { if (localStorage.getItem(attemptKey)) return; } catch { /* ignore */ }
  let sig = "";
  try {
    sig = await bindSig(trader, ref);
  } catch {
    try { localStorage.setItem(attemptKey, "declined"); } catch { /* ignore */ }
    return; // the panel's trade report will bind on their first trade instead
  }
  try { localStorage.setItem(attemptKey, "1"); } catch { /* ignore */ }
  try {
    await fetch(withBase("/api/referral"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "bind", referrer: ref, sig, trader }),
    });
  } catch { /* ignore - retried on the next connect only if not cached */ }
}

/** Build the shareable referral link for an address: the short /r/<code> form when the address
 *  encodes cleanly, else the plain ?ref= fallback. */
export function referralLink(address: string): string {
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const code = encodeRef(address);
  // `?to=app` lands the referee on the launchpad home (buyer/deployer referrals), not the bridge.
  return code ? `${origin}${withBase(`/r/${code}`)}?to=app` : `${origin}${withBase("/")}?ref=${address.toLowerCase()}`;
}

/**
 * Report a connected-wallet trade so the referrer accrues their share. Fire-and-forget.
 *
 * `chain` + `txHash` are ALL that goes on the wire, and that is the whole design: the server
 * fetches the receipt and decodes BOTH halves of the credit - the amount and the asset it is
 * denominated in - from the venue's own events and the launch record. A referral reward is
 * value, so nothing about its size or its unit may be a caller's word for it.
 *
 * `volume` and `quoteSymbol` are still accepted and are no longer SENT. They are kept in the
 * signature only because the trade panel derives them for its own display and passing them
 * costs it nothing; both used to be trusted, and both were bugs of exactly that shape:
 *   • `volume` was a GATE, and the caller derives it on a sell from a displayed price that is
 *     0 when the pool read failed - so a failed DISPLAY read threw away the referrer's whole
 *     credit for a trade the server could have priced to the wei, permanently, since this is
 *     fire-and-forget and nothing ever re-reports a trade;
 *   • `quoteSymbol` was the reward's UNIT, so a trader could move 1,000 USDC and have it
 *     credited as 1,000 WETH in a ledger keyed by symbol - the magnitude was measured and
 *     only the unit was a claim, which is why nothing in the accrual noticed.
 * The route reads neither now (contracts/script/prove-write-path.mjs section 8 posts a real
 * receipt with a lying body and asserts the ledger takes the chain's answer), and a field
 * nobody reads is a field the next round mistakes for an input. So it stops here.
 */
export async function reportTrade(input: { trader: string; chain: string; quoteSymbol?: string; volume?: number; txHash: string }): Promise<void> {
  const ref = getRef();
  if (!ref || !isAddr(input.trader) || ref.toLowerCase() === input.trader.toLowerCase()) return;
  if (!input.txHash) return;
  // Sign the binding (one prompt ever, then cached). If the user declines, still report -
  // the trade counts for an already-bound referrer, but no NEW binding is created.
  let sig = "";
  try { sig = await bindSig(input.trader, ref); } catch { /* declined - report without binding */ }
  try {
    fetch(withBase("/api/referral"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      keepalive: true,
      // Listed rather than spread: a spread puts whatever the caller happens to hold on the
      // wire, and this body is read by a route that credits value off it.
      body: JSON.stringify({ action: "record", referrer: ref, sig, trader: input.trader, chain: input.chain, txHash: input.txHash }),
    }).catch(() => {});
  } catch {
    /* ignore */
  }
}

/** What this address has earned as a referrer. Rewards and volume are keyed by the asset they
 *  were denominated in ("USDC" for every bridge credit), and `referredCount` is a COUNT - the
 *  route never returns the referred addresses themselves. Returns null on any failure, so a
 *  panel can show the link and simply omit numbers it could not read. */
export interface ReferralStats {
  address: string;
  trades: number;
  /** owed per asset, bridge + trade (`rewards` minus what the owner marked paid) */
  rewards: Record<string, number>;
  /** total bridge volume referred, per asset */
  volume: Record<string, number>;
  /** total app FEE the referees generated on trades, per asset (the base the 20% is of) */
  fees: Record<string, number>;
  /** already paid out by the owner, per asset */
  paid: Record<string, number>;
  /** still owed, per asset (rewards - paid) */
  owed: Record<string, number>;
  referredCount: number;
}
const asMap = (v: unknown): Record<string, number> => (v && typeof v === "object" ? (v as Record<string, number>) : {});
export async function fetchReferralStats(address: string): Promise<ReferralStats | null> {
  if (!isAddr(address)) return null;
  try {
    const r = await fetch(withBase(`/api/referral?address=${address.toLowerCase()}`), { cache: "no-store" });
    if (!r.ok) return null;
    const j = await r.json();
    return {
      address: String(j?.address ?? ""),
      trades: Number(j?.trades ?? 0) || 0,
      rewards: asMap(j?.rewards),
      volume: asMap(j?.volume),
      fees: asMap(j?.fees),
      paid: asMap(j?.paid),
      owed: asMap(j?.owed),
      referredCount: Number(j?.referredCount ?? 0) || 0,
    };
  } catch { return null; }
}

// ── OWNER payout view (platform-owner wallet only; gated server-side by the owner's signature) ──
export interface OwnerReferralRow { address: string; referred: number; trades: number; rewards: Record<string, number>; paid: Record<string, number>; owed: Record<string, number> }
export interface OwnerReferralSummary { referrers: OwnerReferralRow[]; payouts: { referrer: string; by: string; at: number; amounts: Record<string, number> }[] }

/** Sign the owner payout message and fetch the full summary. Returns null on decline/failure. */
export async function fetchOwnerReferralSummary(): Promise<OwnerReferralSummary | null> {
  const at = Date.now();
  let sig: string;
  try { sig = await signMessage(wagmiConfig, { message: referralOwnerMessage("summary", at) }); }
  catch { return null; }
  try {
    const r = await fetch(withBase("/api/referral"), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "owner-summary", at, sig }),
    });
    if (!r.ok) return null;
    const j = await r.json();
    if (!j?.ok) return null;
    return { referrers: Array.isArray(j.referrers) ? j.referrers : [], payouts: Array.isArray(j.payouts) ? j.payouts : [] };
  } catch { return null; }
}

/** Mark a referrer settled (owner only). Records the payout off-chain; moves no funds. */
export async function markReferralPaid(referrer: string): Promise<{ ok: boolean; reason?: string }> {
  if (!isAddr(referrer)) return { ok: false, reason: "bad referrer" };
  const at = Date.now();
  let sig: string;
  try { sig = await signMessage(wagmiConfig, { message: referralOwnerMessage("mark-paid", at, referrer) }); }
  catch { return { ok: false, reason: "declined" }; }
  try {
    const r = await fetch(withBase("/api/referral"), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "mark-paid", referrer, at, sig }),
    });
    const j = await r.json().catch(() => ({}));
    return { ok: Boolean(j?.ok), reason: j?.reason ?? j?.error };
  } catch { return { ok: false, reason: "network" }; }
}

/** Shareable link that lands on the BRIDGE with this referrer attached (short /r/<code> form). */
export function bridgeReferralLink(address: string): string {
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const code = encodeRef(address);
  return code ? `${origin}${withBase(`/r/${code}`)}` : `${origin}${withBase("/bridge")}?ref=${address.toLowerCase()}`;
}

/**
 * Report a completed bridge burn so the referrer accrues their share (20% of the live fee = bridgeReferralBps(), e.g. 0.22% at a 1.1% fee, of
 * the bridged amount at the live 1% fee; bridgeReferralBps() is the one source the server credits).
 * Fire-and-forget, and deliberately thin on the wire: only the source DOMAIN and the burn
 * hash go up. The server pulls the receipt, finds Circle's DepositForBurn log, checks the
 * depositor is this trader, and takes the amount from the event - for the same reason the
 * trade path does (see reportTrade): a referral reward is value, so its size is never the
 * caller's word.
 */
export async function reportBridgeBurn(input: { trader: string; src: number; txHash: string }): Promise<void> {
  const ref = getRef();
  if (!isAddr(input.trader) || !/^0x[0-9a-fA-F]{64}$/.test(input.txHash || "")) return;
  // Report even with no ref stored in THIS browser: the server may already hold the binding.
  let sig = "";
  if (ref && ref.toLowerCase() !== input.trader.toLowerCase()) { try { sig = await bindSig(input.trader, ref); } catch { /* declined - an existing binding still counts */ } }
  // A burn reported before it is mined answers "tx not found": try again for ~5 minutes (it was lost before).
  const body = JSON.stringify({ action: "record-bridge", referrer: ref || undefined, sig, trader: input.trader, src: input.src, txHash: input.txHash });
  void (async () => {
    for (let i = 0; i < 15; i++) {
      const j = await fetch(withBase("/api/referral"), { method: "POST", headers: { "content-type": "application/json" }, keepalive: true, body })
        .then((r) => r.json()).catch(() => null) as { ok?: boolean; reason?: string } | null;
      if (j && (j.ok || j.reason !== "tx not found")) return;
      await new Promise((r) => setTimeout(r, 20_000));
    }
  })();
}

/** After a stock / Uni-stock / one-tx bundle trade succeeds on a MAINNET EVM chain: report its hash.
 *  The server reads the fee the transaction paid our fee wallets from its own logs and credits the
 *  trader's referrer 20% of it (record-fee). Retried for ~5 minutes while the tx is not yet visible. */
export async function reportFee(input: { trader: string; chain: string; product: "stock" | "unistock" | "otc" | "bundle"; txHash: string }): Promise<void> {
  if (!isAddr(input.trader) || !/^0x[0-9a-fA-F]{64}$/.test(input.txHash || "")) return;
  const ref = getRef();
  let sig = "";
  if (ref && ref.toLowerCase() !== input.trader.toLowerCase()) { try { sig = await bindSig(input.trader, ref); } catch { /* declined: an existing binding still counts */ } }
  const body = JSON.stringify({ action: "record-fee", referrer: ref || undefined, sig, ...input });
  void (async () => {
    for (let i = 0; i < 15; i++) {
      const j = await fetch(withBase("/api/referral"), { method: "POST", headers: { "content-type": "application/json" }, keepalive: true, body })
        .then((r) => r.json()).catch(() => null) as { ok?: boolean; reason?: string } | null;
      if (j && (j.ok || j.reason !== "tx not found")) return;
      await new Promise((r) => setTimeout(r, 20_000));
    }
  })();
}

/** After a Relay bridge succeeds: report its request id. The server checks Relay's own record (success,
 *  the platform's fee, this wallet as user or recipient) and credits the referrer 20% of that fee.
 *  Sent whether or not this browser stored a ref: the server may already hold the binding. */
export async function reportRelayBridge(input: { trader: string; requestId: string }): Promise<void> {
  if (!isAddr(input.trader) || !/^0x[0-9a-fA-F]{64}$/.test(input.requestId || "")) return;
  const ref = getRef();
  let sig = "";
  if (ref && ref.toLowerCase() !== input.trader.toLowerCase()) { try { sig = await bindSig(input.trader, ref); } catch { /* declined */ } }
  try {
    fetch(withBase("/api/referral"), {
      method: "POST", headers: { "content-type": "application/json" }, keepalive: true,
      body: JSON.stringify({ action: "record-relay", referrer: ref ?? undefined, sig, trader: input.trader, requestId: input.requestId }),
    }).catch(() => {});
  } catch { /* ignore */ }
}

/** The referrer the connected trader is bound to (server binding, first touch), or null - cached for the tab. The bundle
 *  pays that referrer 20% of each bundle fee from the bundle wallets, in the same transaction as the platform's share. */
const refOfCache = new Map<string, Promise<string | null>>();
export function fetchReferrerOf(trader: string): Promise<string | null> {
  const k = trader.toLowerCase();
  let p = refOfCache.get(k);
  if (!p) {
    p = fetch(withBase(`/api/referral?referrer-of=${k}`), { cache: "no-store" }).then((r) => r.json()).then((j: { referrer?: string | null }) => (j.referrer && isAddr(j.referrer) ? j.referrer : null)).catch(() => null);
    refOfCache.set(k, p);
  }
  return p;
}

/** A one-transaction bundle chunk landed: its sender (a bundle wallet) signs, with its own key, that it trades for the
 *  connected owner, and the server credits the owner's bound referrer 20% of the fee that transaction paid. */
export async function reportBundleFee(input: { hash: string; wallet: string; secret: `0x${string}` }): Promise<void> {
  const owner = getAccount(wagmiConfig).address;
  if (!owner || !isAddr(input.wallet) || !/^0x[0-9a-fA-F]{64}$/.test(input.hash)) return;
  // Loaded here, not at the top: this file is on every page (ReferralCapture) and viem/accounts brings secp256k1 (~28 KB gz).
  const { privateKeyToAccount } = await import("viem/accounts");
  const walletSig = await privateKeyToAccount(input.secret).signMessage({ message: bundleAttestMessage(input.wallet, owner, input.hash) }).catch(() => "");
  if (!walletSig) return;
  const body = JSON.stringify({ action: "record-fee", product: "bundle", chain: "arc-mainnet", trader: owner, txHash: input.hash, wallet: input.wallet, walletSig });
  for (let i = 0; i < 15; i++) {
    const j = await fetch(withBase("/api/referral"), { method: "POST", headers: { "content-type": "application/json" }, keepalive: true, body })
      .then((r) => r.json()).catch(() => null) as { ok?: boolean; reason?: string } | null;
    if (j && (j.ok || j.reason !== "tx not found")) return;
    await new Promise((r) => setTimeout(r, 20_000));
  }
}
