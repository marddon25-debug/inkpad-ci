// The public Solana ⇄ Arc tool (/tools): PURE rules — derived wallets, UniPad's fee, and the hub arithmetic.
// No React, no network: scripts/solarc.test.mjs drives every function here.
//
// WALLETS. The Arc wallets are DERIVED from one signature the visitor's Solana wallet makes over a fixed
// message (ed25519 signatures are deterministic), so the same wallets come back on every visit and the
// platform stores nothing: lose the tab, reconnect the wallet, sign, and the wallets (and their USDC) are
// back. A vanity wallet is a derived base key + an offset the grinder found; the page keeps the offset and
// shows it as a recovery code ("v3+18422931"), and offers the raw key for export.
//
// ROUTES (cheapest AND fastest — one bridge, never one per wallet; owner fee rule 2026-10-29):
//   Solana → Arc   ONE Fast-Transfer burn from the visitor's Solana wallet, forwarded by Circle into a hub
//                  wallet on Arc; the hub pays UniPad's 1% and then every other wallet by multi-send.
//   Arc → Solana   every derived wallet sweeps to the hub on Arc; the hub pays the 1%, then ONE burn,
//                  forwarded by Circle to the Solana recipient.
import { concatHex, keccak256, toHex, type Address, type Hex } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { BUNDLE_XFUND_FEE_BPS, feeAt } from "@/lib/bundleFund";

/** The ORIGINAL message (2026-10-29 to 2026-10-31), kept forever so wallets made with it stay reachable
 *  ("Unlock older wallets"). It names no site, so a copycat page could ask for the same signature: replaced below. */
export const SOLARC_DERIVE_MESSAGE =
  "UniPad Tools - Solana to Arc wallets\n\nSign to unlock your Arc wallets for bulk transfers. This signature derives those wallets, and anyone with it controls their funds - never share it. Signing costs nothing and sends no transaction.";
/** The CURRENT message (owner decision 2026-10-31): Sign-In-With-Solana format bound to unipad.club, so wallets
 *  that read SIWS (Phantom, Solflare, Backpack) warn when any other site asks for it. Every field is FIXED (the
 *  nonce and date included) so the signature, and so every wallet derived from it, is the same on every visit.
 *  Fixed forever, byte for byte: scripts/solarc.test.mjs pins it. */
export const SOLARC_DOMAIN = "unipad.club";
export function solarcDeriveMessage(owner: string): string {
  return `${SOLARC_DOMAIN} wants you to sign in with your Solana account:
${owner}

Unlock your UniPad Tools wallets (Arc and Solana). This signature derives those wallets and anyone with it controls their funds: sign it only on https://${SOLARC_DOMAIN}. Signing costs nothing and sends no transaction.

URI: https://${SOLARC_DOMAIN}/launchpad/tools
Version: 1
Chain ID: mainnet
Nonce: unipadtoolswallets2
Issued At: 2026-10-31T00:00:00.000Z`;
}
/** The CURRENT message (2026-10-31, after the SIWS one above was live a few hours): plain text that names the site and
 *  the account. The SIWS form had to carry a FIXED "Issued At" to stay deterministic, and Phantom marks any sign-in
 *  issued more than a few minutes ago as "invalid", so it showed every visitor a red warning. This first line is
 *  deliberately not the SIWS header, so wallets show it as an ordinary message with the requesting site. Fixed
 *  forever, byte for byte (scripts/solarc.test.mjs pins it); the SIWS wallets stay reachable as "older". */
export function solarcDeriveMessageV3(owner: string): string {
  return `UniPad Tools on ${SOLARC_DOMAIN}

Unlock your UniPad Tools wallets (Arc and Solana) for this account:
${owner}

This signature derives those wallets and anyone with it controls their funds: sign it only on https://${SOLARC_DOMAIN}. Signing costs nothing and sends no transaction.`;
}
export const SOLARC_FEE_BPS = BUNDLE_XFUND_FEE_BPS; // 1% — funding across chains
export const SOLARC_FEE_WALLET: Address = "0xa6274c9b22C127143B201294EDdc51C344444444";
export const SOLARC_MAX_WALLETS = 200;
/** Recipients per Multicall3 multi-send on Arc (well inside its 2^24 per-transaction gas cap). */
export const MULTISEND_CHUNK = 100;
/** Gas the hub budgets, in USDC micro-units: per transfer it sends, and per multi-send transaction
 *  (Arc gas ≈ 25 gwei: a transfer costs ~0.0005 USDC; budgets are 5× that). Unused budget stays on the hub. */
export const GAS_PER_PAYOUT = 2_500n;
export const GAS_PER_CHUNK = 20_000n;
/** Arc → Solana, the hub's own gas: fee transfer + USDC approval + burn (~300k gas), in wei at the gas price. */
export const HUB_BURN_GAS_UNITS = 360_000n;
export const TRANSFER_GAS_UNITS = 26_250n;
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SCALE = 10n ** 12n;

/** keccak of the wallet's signature bytes: the visitor's seed. */
export const seedFromSignature = (signature: Uint8Array): Hex => keccak256(signature);
const keyFrom = (h: Hex): Hex => `0x${((BigInt(h) % (SECP_N - 1n)) + 1n).toString(16).padStart(64, "0")}`;
/** Arc wallet #index (0-based). */
export const arcKeyAt = (seed: Hex, index: number): Hex => keyFrom(keccak256(concatHex([seed, toHex(`solarc:arc:${index}`)])));
/** Middle Solana wallet #index's 32-byte Ed25519 private key (the "Solana → many Solana → many Arc" route):
 *  derived like the Arc wallets, so the same middle wallets (and anything left on them) come back on every visit. */
export const solMidKeyAt = (seed: Hex, index: number): Hex => keccak256(concatHex([seed, toHex(`solarc:sol:${index}`)]));
/** The base key vanity search #n steps from. */
export const vanityBaseKey = (seed: Hex, n: number): Hex => keyFrom(keccak256(concatHex([seed, toHex(`solarc:vanity:${n}`)])));
/** base + offset, the key the grinder's hit stands for. */
export function keyPlus(base: Hex, offset: number | bigint): Hex {
  const k = (BigInt(base) + BigInt(offset)) % SECP_N;
  if (k === 0n) throw new Error("degenerate key");
  return `0x${k.toString(16).padStart(64, "0")}`;
}
export const vanityRecovery = (n: number, offset: number | bigint | string) => `v${n}+${offset}`;
export function parseVanityRecovery(code: string): { n: number; offset: bigint } | null {
  const m = /^v(\d{1,6})\+(\d{1,20})$/.exec(code.trim());
  return m ? { n: Number(m[1]), offset: BigInt(m[2]) } : null;
}
export const addressOfKey = (key: Hex): Address => privateKeyToAddress(key);

/** "1.5" → 1_500_000n; refuses anything but a plain positive amount with ≤6 decimals. */
export function usdcMicro(text: string, label = "Amount"): bigint {
  const t = (text ?? "").trim();
  const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(t);
  if (!m) throw new Error(`${label}: a plain USDC amount with at most 6 decimals.`);
  const v = BigInt(m[1]) * 1_000_000n + BigInt(((m[2] ?? "") + "000000").slice(0, 6));
  if (v <= 0n) throw new Error(`${label} must be above zero.`);
  return v;
}
export const usdcText = (micro: bigint): string => {
  const neg = micro < 0n; const v = neg ? -micro : micro;
  const f = (v % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${v / 1_000_000n}${f ? `.${f}` : ""}`;
};

// ── Solana → Arc ──────────────────────────────────────────────────────────────────────────────
export interface SolToArcPlan {
  hub: Address;
  /** Every destination and what it ends up with (the hub's own share included). */
  credits: Array<{ to: Address; amount: bigint }>;
  /** The hub pays these after the mint lands (all destinations but the hub). */
  payouts: Array<{ to: Address; amount: bigint }>;
  fee: bigint;
  gas: bigint;
  /** What must ARRIVE on the hub: Σ credits + fee + gas. */
  arrive: bigint;
}
export function planSolToArc(credits: ReadonlyArray<{ to: Address; amount: bigint }>, hub: Address, feeBps: number = SOLARC_FEE_BPS): SolToArcPlan {
  if (!credits.length) throw new Error("Choose the Arc wallets to fund.");
  if (credits.length > SOLARC_MAX_WALLETS) throw new Error(`At most ${SOLARC_MAX_WALLETS} Arc wallets per run.`);
  const seen = new Set<string>();
  for (const c of credits) {
    if (seen.has(c.to.toLowerCase())) throw new Error(`${c.to.slice(0, 10)}… is listed twice.`);
    seen.add(c.to.toLowerCase());
    if (c.amount <= 0n) throw new Error("Every wallet needs an amount above zero.");
  }
  const sum = credits.reduce((s, c) => s + c.amount, 0n);
  const payouts = credits.filter((c) => c.to.toLowerCase() !== hub.toLowerCase());
  const fee = feeAt(sum, feeBps);
  const chunks = BigInt(Math.ceil(payouts.length / MULTISEND_CHUNK));
  const gas = GAS_PER_PAYOUT * BigInt(payouts.length + 1) + GAS_PER_CHUNK * chunks;
  return { hub, credits: [...credits], payouts, fee, gas, arrive: sum + fee + gas };
}

/** ceil(amount × bps / 10,000) + 1 (Circle's protocol fee, fractional bps allowed: Solana fast = 0.25). */
export function protocolFee(amount: bigint, bps: number): bigint {
  if (!(bps > 0)) return 0n;
  const scaled = BigInt(Math.round(bps * 1_000_000));
  return (amount * scaled + 10_000_000_000n - 1n) / 10_000_000_000n + 1n;
}
/** The smallest burn whose arrival (burn − protocol fee − forward fee) covers `arrive`, and its maxFee.
 *  With forwarding, Circle keeps the whole maxFee: it is the PRICE, so it is never padded. */
export function burnFor(arrive: bigint, protocolBps: number, forwardFee: bigint): { burn: bigint; maxFee: bigint } {
  let burn = arrive + forwardFee + protocolFee(arrive + forwardFee, protocolBps);
  for (let i = 0; i < 64 && burn - protocolFee(burn, protocolBps) - forwardFee < arrive; i++) burn += 1n;
  return { burn, maxFee: protocolFee(burn, protocolBps) + forwardFee };
}

// ── Arc → Solana ─────────────────────────────────────────────────────────────────────────────
export interface ArcToSolPlan {
  hub: Address;
  sweeps: Array<{ from: Address; valueWei: bigint; gasWei: bigint }>;
  skipped: Array<{ from: Address; reason: string }>;
  /** What the hub holds once every sweep lands, in wei (18 dp: Arc's native USDC). */
  hubWei: bigint;
  feeWei: bigint;
  hubGasWei: bigint;
  /** The burn (6 dp), Circle's forward price, and what reaches the Solana wallet. */
  burn: bigint;
  maxFee: bigint;
  receive: bigint;
}
export function planArcToSol(p: { senders: readonly Address[]; hub: Address; balancesWei: ReadonlyMap<string, bigint>; gasPriceWei: bigint; forwardFee: bigint; feeBps?: number }): ArcToSolPlan {
  if (!p.senders.length) throw new Error("Choose the Arc wallets that send.");
  if (p.senders.length > SOLARC_MAX_WALLETS) throw new Error(`At most ${SOLARC_MAX_WALLETS} Arc wallets per run.`);
  if (!p.senders.some((s) => s.toLowerCase() === p.hub.toLowerCase())) throw new Error("The hub must be one of the sending wallets.");
  const sweeps: ArcToSolPlan["sweeps"] = [];
  const skipped: ArcToSolPlan["skipped"] = [];
  const gasWei = TRANSFER_GAS_UNITS * p.gasPriceWei;
  let hubWei = p.balancesWei.get(p.hub.toLowerCase()) ?? 0n;
  for (const from of p.senders) {
    if (from.toLowerCase() === p.hub.toLowerCase()) continue;
    const bal = p.balancesWei.get(from.toLowerCase());
    if (bal === undefined) { skipped.push({ from, reason: "balance unread" }); continue; }
    // Below 0.001 USDC after gas a sweep costs more than it moves.
    if (bal <= gasWei + 1_000n * SCALE) { skipped.push({ from, reason: bal === 0n ? "empty" : "too little to cover its gas" }); continue; }
    sweeps.push({ from, valueWei: bal - gasWei, gasWei });
    hubWei += bal - gasWei;
  }
  const hubGasWei = HUB_BURN_GAS_UNITS * p.gasPriceWei;
  const hub6 = hubWei / SCALE;
  const feeWei = feeAt(hub6, p.feeBps ?? SOLARC_FEE_BPS) * SCALE;
  const burnWei = hubWei - feeWei - hubGasWei;
  const burn = burnWei > 0n ? burnWei / SCALE : 0n;
  if (burn <= p.forwardFee) throw new Error(`Not enough USDC to bridge: ${usdcText(burn)} USDC after fees and gas, against Circle's ${usdcText(p.forwardFee)} delivery price.`);
  return { hub: p.hub, sweeps, skipped, hubWei, feeWei, hubGasWei, burn, maxFee: p.forwardFee, receive: burn - p.forwardFee };
}

/** Spread one amount over N wallets, or a range drawn per wallet from a seed (deterministic per preview). */
export function drawAmounts(count: number, sizing: { kind: "same"; amount: bigint } | { kind: "range"; min: bigint; max: bigint; seed: string }): bigint[] {
  if (sizing.kind === "same") return Array.from({ length: count }, () => sizing.amount);
  if (sizing.min <= 0n || sizing.max < sizing.min) throw new Error("The range needs 0 < min ≤ max.");
  const span = sizing.max - sizing.min + 1n;
  return Array.from({ length: count }, (_, i) => sizing.min + BigInt(keccak256(toHex(`${sizing.seed}:${i}`))) % span);
}

// ── Solana → many Solana → many Arc ─────────────────────────────────────────────────────────────
//   step 1  the visitor's wallet funds middle Solana wallet #k (derived) with the burn + the SOL it needs;
//   step 2  middle #k burns everything to Arc wallet #k (Fast Transfer, forwarded: no Arc gas needed).
//   Middle #1 also carries UniPad's 1% + one transfer's gas, which Arc wallet #1 pays on to the fee wallet.
export interface SolChainLeg { arc: Address; deliver: bigint; burn: bigint; maxFee: bigint }
export interface SolChainPlan { legs: SolChainLeg[]; fee: bigint; feeGas: bigint; totalBurn: bigint }
export function planSolChain(p: { arc: readonly Address[]; amounts: readonly bigint[]; fastBps: number; forwardFee: bigint; feeBps?: number }): SolChainPlan {
  if (!p.arc.length) throw new Error("Choose the Arc wallets that receive.");
  if (p.arc.length > SOLARC_MAX_WALLETS) throw new Error(`At most ${SOLARC_MAX_WALLETS} Arc wallets per run.`);
  if (p.amounts.length !== p.arc.length || p.amounts.some((a) => a <= 0n)) throw new Error("Every wallet needs an amount above zero.");
  const seen = new Set<string>();
  for (const a of p.arc) { if (seen.has(a.toLowerCase())) throw new Error(`${a.slice(0, 10)}… is listed twice.`); seen.add(a.toLowerCase()); }
  const fee = feeAt(p.amounts.reduce((s, a) => s + a, 0n), p.feeBps ?? SOLARC_FEE_BPS);
  const feeGas = fee > 0n ? GAS_PER_PAYOUT : 0n;
  const legs = p.arc.map((arc, i) => {
    const deliver = p.amounts[i] + (i === 0 ? fee + feeGas : 0n);
    return { arc, deliver, ...burnFor(deliver, p.fastBps, p.forwardFee) };
  });
  return { legs, fee, feeGas, totalBurn: legs.reduce((s, l) => s + l.burn, 0n) };
}
/** SOL each middle wallet gets: Circle's MessageSent account rent + fees, and it stays rent-exempt after. */
export const midLamports = (messageRent: bigint, rentExemptMin: bigint, feeBudget = 250_000n): bigint => messageRent + rentExemptMin + feeBudget;
