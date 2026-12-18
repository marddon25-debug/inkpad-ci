// TON's bundle spec (pure), for the UniPad TON pad (lib/ton/config.ts; the live network is the first deployed one,
// mainnet when it is live, else testnet). A token is its CURVE address (the pad trades curves; the jetton minter is read
// from the curve). Also exports the pure message planning the TON adapter signs: each bundle wallet is a wallet v5r1
// that sends ONE external message carrying its trade AND the fee transfers (scripts/bundle-adapter.test.mjs).
import { Address, beginCell, toNano, type Cell } from "@ton/core";
import { isTonAddress as tonShape, type ChainSpec } from "@/lib/bundle/adapter";
import { referralSplit } from "@/lib/bundleDesk";
export { worstOrderMins } from "@/lib/bundle/specs/sui";
import { TON_CHAINS, tonLive, type TonConfig } from "@/lib/ton/config";

/** The network the TON bundle runs on: mainnet once its factory is live, else testnet. */
export const TON_BUNDLE_NET: TonConfig = TON_CHAINS.filter(tonLive).find((c) => c.network === "mainnet") ?? TON_CHAINS.filter(tonLive)[0] ?? TON_CHAINS[0];

// ── UniPad curve constants (contracts/ton/src/curve.tact, mirrored in lib/ton/core.ts) ──
export const TON_BUY_GAS = toNano("0.12"); // attached to a buy on top of tonIn
export const TON_SELL_FWD = toNano("0.1"); // forward_ton_amount of a sell (the curve needs >= 0.08)
export const TON_SELL_VALUE = toNano("0.2"); // sent to the seller's jetton wallet with a sell (the rest comes back)
const OP_BUY = 0x554e0021;
const OP_SELL = 0x554e0022;
/** Jetton transfer for a sweep: its own gas, no forward payload. */
export const TON_JETTON_SWEEP_VALUE = toNano("0.05");
/** TON each bundle wallet keeps for its own gas: a sell's 0.2 (mostly refunded) + the v5 storage/compute fees. */
export const TON_WALLET_GAS = toNano("0.25");
/** Wallet v5r1 sends at most 255 out actions per external message. */
export const TON_V5_MAX_MESSAGES = 255;

export function tonNormalize(input: string): string {
  const s = input.trim();
  if (!tonShape(s)) throw new Error("That is not a TON address.");
  return Address.parse(s).toRawString();
}

export const tonDetect = (s: string): boolean => {
  const t = s.trim();
  if (!tonShape(t)) return false;
  try { Address.parse(t); return true; } catch { return false; }
};

/** A message a v5 wallet sends: destination, nanoTON, body, bounce. */
export interface TonOutMsg { to: string; value: bigint; body: Cell | null; bounce: boolean; note: string }

/** The bundle fee transfers of one leg (platform + referrer), as plain TON messages in the SAME external message. The
 *  referrer is dropped (its share stays with the platform) when missing, malformed, or the owner / a bundle wallet. */
export function tonFeeMessages(fee: bigint, treasury: string, referrer: string | null | undefined, exclude: readonly string[] = []): TonOutMsg[] {
  if (fee <= 0n) return [];
  let ref: string | null = null;
  try { ref = referrer ? tonNormalize(referrer) : null; } catch { ref = null; }
  const ex = new Set(exclude.map((a) => { try { return tonNormalize(a); } catch { return a; } }));
  if (ref && (ex.has(ref) || ref === tonNormalize(treasury))) ref = null;
  const { platform, referral } = referralSplit(fee, !!ref);
  return [
    ...(platform > 0n ? [{ to: tonNormalize(treasury), value: platform, body: null, bounce: false, note: "platform fee" }] : []),
    ...(ref && referral > 0n ? [{ to: ref, value: referral, body: null, bounce: false, note: "referral share" }] : []),
  ];
}

/** UniPadCurve Buy body (lib/ton/core.ts buyBody). */
export function tonBuyBody(p: { tonIn: bigint; minTokensOut: bigint; deadline: number; referrer?: string | null }): Cell {
  return beginCell().storeUint(OP_BUY, 32).storeUint(0, 64)
    .storeCoins(p.tonIn).storeCoins(p.minTokensOut).storeUint(p.deadline, 32)
    .storeAddress(p.referrer ? Address.parse(p.referrer) : null).endCell();
}

/** The jetton transfer to the seller's own jetton wallet that sells into the curve (lib/ton/core.ts sellTransferBody). */
export function tonSellBody(p: { amount: bigint; curve: string; owner: string; minTonOut: bigint; deadline: number; referrer?: string | null }): Cell {
  const payload = beginCell().storeUint(OP_SELL, 32).storeCoins(p.minTonOut).storeUint(p.deadline, 32)
    .storeAddress(p.referrer ? Address.parse(p.referrer) : null).endCell();
  return beginCell().storeUint(0x0f8a7ea5, 32).storeUint(0, 64).storeCoins(p.amount)
    .storeAddress(Address.parse(p.curve)).storeAddress(Address.parse(p.owner))
    .storeUint(0, 1).storeCoins(TON_SELL_FWD).storeUint(1, 1).storeRef(payload).endCell();
}

/** A plain jetton transfer (sweep): tokens to `to`, excess back to `owner`, no forward payload. */
export function tonJettonTransferBody(p: { amount: bigint; to: string; owner: string }): Cell {
  return beginCell().storeUint(0x0f8a7ea5, 32).storeUint(0, 64).storeCoins(p.amount)
    .storeAddress(Address.parse(p.to)).storeAddress(Address.parse(p.owner))
    .storeUint(0, 1).storeCoins(0n).storeUint(0, 1).endCell();
}

/** One wallet's buy: the curve buy (tonIn + gas) then the fee transfers, all in ONE external message. The fee is
 *  taken out of `amount` (as on Arc): tonIn = amount - fee. */
export function tonBuyMessages(p: { curve: string; amount: bigint; feeBps: number; minTokensOut: bigint; deadline: number; treasury: string; referrer?: string | null; exclude?: string[] }): { msgs: TonOutMsg[]; fee: bigint; tonIn: bigint } {
  if (p.amount <= 0n) throw new Error("Nothing to buy.");
  const fee = (p.amount * BigInt(Math.max(0, Math.floor(p.feeBps)))) / 10_000n;
  const tonIn = p.amount - fee;
  const msgs: TonOutMsg[] = [
    { to: tonNormalize(p.curve), value: tonIn + TON_BUY_GAS, body: tonBuyBody({ tonIn, minTokensOut: p.minTokensOut, deadline: p.deadline, referrer: p.referrer ?? null }), bounce: true, note: "buy" },
    ...tonFeeMessages(fee, p.treasury, p.referrer, p.exclude),
  ];
  return { msgs, fee, tonIn };
}

/** One wallet's sell: the jetton transfer into the curve, then the fee (bps of the quoted proceeds at the worst
 *  landing order, paid from the wallet's TON in the same external message). */
export function tonSellMessages(p: { jettonWallet: string; curve: string; owner: string; amount: bigint; minTonOut: bigint; quotedOut: bigint; feeBps: number; deadline: number; treasury: string; referrer?: string | null; exclude?: string[] }): { msgs: TonOutMsg[]; fee: bigint } {
  if (p.amount <= 0n) throw new Error("Nothing to sell.");
  const fee = p.quotedOut > 0n ? (p.quotedOut * BigInt(Math.max(0, Math.floor(p.feeBps)))) / 10_000n : 0n;
  const msgs: TonOutMsg[] = [
    { to: tonNormalize(p.jettonWallet), value: TON_SELL_VALUE, body: tonSellBody({ amount: p.amount, curve: p.curve, owner: p.owner, minTonOut: p.minTonOut, deadline: p.deadline, referrer: p.referrer ?? null }), bounce: true, note: "sell" },
    ...tonFeeMessages(fee, p.treasury, p.referrer, p.exclude),
  ];
  return { msgs, fee };
}

export const tonSpec: ChainSpec = {
  chain: "ton",
  family: "ton",
  label: TON_BUNDLE_NET.label,
  limits: {
    maxWallets: 50,
    gasSymbol: "TON",
    quoteSymbol: "TON",
    quoteDecimals: 9,
    sameBlockLikely: false,
    notes: [
      "Each bundle wallet is its own wallet v5r1 and sends ONE external message carrying its trade and the fee transfers (v5 allows up to 255 messages per transaction). TonConnect wallets send at most 4 messages, so funding goes into wallet 1, which pays the others.",
      "A buy attaches 0.12 TON of gas on top of the amount; a sell sends 0.2 TON to the seller's jetton wallet (the curve needs at least 0.08 TON forwarded) and the unused part comes back. Funding leaves 0.25 TON per wallet.",
      "TON is asynchronous: a trade settles over several blocks (wallet, jetton wallet, curve, payout), so legs from many wallets usually land a few seconds apart rather than in one block.",
      "Keyless toncenter allows about 1 request per second, so reads and sends are paced and retried on 429: 50 wallets take about a minute.",
      "Paste the curve address. The bundle fee goes to the factory treasury (read from the factory config).",
    ],
  },
  detect: tonDetect,
  normalize: tonNormalize,
  explorerTx: (h) => `${TON_BUNDLE_NET.explorer}/transaction/${h}`,
  explorerAddress: (a) => `${TON_BUNDLE_NET.explorer}/${a}`,
};
