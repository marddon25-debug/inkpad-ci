// STARKStock instant buy ("mint-first"): the keeper's steps for one instant order, on injected deps (live:
// stockMintFirstLive.ts; tests: scripts/stock-mint-first-keeper.test.mjs). Every step is idempotent (keyed by the
// route B buy hash) and moves the order forward one state at most:
//   quoted -> paid (the buyer's Starknet tx confirmed with EXACTLY the quoted calls)
//          -> minted (mint_early landed)   | owed (could not mint early: minted once its backing lands)
//          -> backed (the real delivery of THIS order's box reached the vault; delivered amount recorded)
//          -> converted (the buyer holds plain S-)
//   pay_mismatch: the tx did not carry the quoted calls; nothing is minted, the watchdog pages.
// The minter never mints before the payment confirms, never more than the quote's shares, never for a paused or
// foreign-minter vault, and never twice for an order (the vault refuses a used order id as well).
import { earlyOrderId, mintEarlyCall, convertCall, orderIncome, type SnCall, type VaultView } from "../../starknet/stockMintFirst";

export type MfState = "quoted" | "paid" | "minted" | "owed" | "backed" | "converted" | "pay_mismatch";

export interface MfOrder {
  hash: string; // route B buy hash (bytes32)
  orderId: string; // felt (earlyOrderId)
  ticker: string;
  vault: string;
  decimals: number;
  buyer: string;
  usdcIn6: string;
  shares: string;
  firmPx6: string;
  livePx6: string;
  quotedAt: number;
  /** the exact Starknet calls the buyer was given to sign (the payment); the minter mints only against these */
  payCalls?: SnCall[];
  state: MfState;
  payTx?: string;
  paidAt?: number;
  mintTx?: string;
  mintedAt?: number;
  box?: string;
  messageId?: string;
  delivered?: string;
  backedAt?: number;
  convertTx?: string;
  convertedAt?: number;
  /** delivered - shares, raw (negative = shortfall the owner covers) */
  incomeShares?: string;
  incomeUsd6?: string;
  note?: string;
}

export interface KeeperDeps {
  now(): number;
  load(hash: string): Promise<MfOrder | null>;
  save(o: MfOrder): Promise<void>;
  /** true: tx succeeded and carries exactly the order's calls from the buyer; false: it does not; null: not yet known */
  paymentOk(o: MfOrder, tx: string): Promise<boolean | null>;
  view(o: MfOrder): Promise<VaultView | null>;
  /** route B's newOrdersProblem("buy") unchanged; a mint is refused while it says no */
  gate(): Promise<string | null>;
  /** sends the minter's multicall; resolves with the tx hash only after a SUCCESS receipt; throws otherwise */
  sendMinter(calls: SnCall[]): Promise<string>;
  alarm(a: { key: string; level: "page" | "warn" | "info"; text: string }): Promise<void>;
}

export function newOrder(p: { hash: string; ticker: string; vault: string; decimals: number; buyer: string; usdcIn6: bigint; shares: bigint; firmPx6: bigint; livePx6: bigint; now: number; payCalls?: SnCall[] }): MfOrder {
  return {
    payCalls: p.payCalls,
    hash: p.hash, orderId: earlyOrderId(p.hash), ticker: p.ticker, vault: p.vault, decimals: p.decimals, buyer: p.buyer,
    usdcIn6: String(p.usdcIn6), shares: String(p.shares), firmPx6: String(p.firmPx6), livePx6: String(p.livePx6), quotedAt: p.now, state: "quoted",
  };
}

/** May the vault take this mint right now? null = yes, else why not. */
function mintProblem(v: VaultView | null, shares: bigint): string | null {
  if (!v) return "vault unread";
  if (v.paused) return "vault paused";
  if (shares > v.room) return "no room";
  return null;
}

/** The buyer's payment tx is known: check it, then mint early if the vault and the lane allow; else owe. */
export async function onPaid(d: KeeperDeps, hash: string, tx: string): Promise<MfOrder | null> {
  const o = await d.load(hash);
  if (!o) return null;
  if (o.state !== "quoted" && o.state !== "paid") return o;
  if (o.state === "quoted") {
    const ok = await d.paymentOk(o, tx).catch(() => null);
    if (ok === null) return o;
    if (!ok) {
      o.state = "pay_mismatch"; o.payTx = tx; o.note = "payment does not match the quoted calls";
      await d.save(o);
      await d.alarm({ key: `mf:paymismatch:${hash}`, level: "page", text: `Instant order ${hash.slice(0, 10)}: payment tx ${tx} does not match its quote. Nothing minted.` });
      return o;
    }
    o.state = "paid"; o.payTx = tx; o.paidAt = d.now();
    await d.save(o);
  }
  return mintNow(d, o, "early");
}

async function mintNow(d: KeeperDeps, o: MfOrder, why: "early" | "late"): Promise<MfOrder> {
  const shares = BigInt(o.shares);
  const lane = await d.gate().catch(() => "gate unread");
  const problem = why === "early" && lane ? lane : mintProblem(await d.view(o).catch(() => null), shares);
  if (problem) {
    if (o.state !== "owed") {
      o.state = "owed"; o.note = problem;
      await d.save(o);
      await d.alarm({ key: `mf:owed:${o.hash}`, level: "warn", text: `Instant order ${o.hash.slice(0, 10)} paid but not minted (${problem}); it is minted when its backing lands.` });
    }
    return o;
  }
  try {
    o.mintTx = await d.sendMinter([mintEarlyCall(o.vault, o.orderId, o.buyer, shares)]);
  } catch (e) {
    // a reverted or unsent mint: the vault refused (cap, age stop, used id) or the send failed. Owe it; never retry blind.
    o.state = "owed"; o.note = `mint failed: ${String((e as Error)?.message ?? e).slice(0, 120)}`;
    await d.save(o);
    await d.alarm({ key: `mf:owed:${o.hash}`, level: "warn", text: `Instant order ${o.hash.slice(0, 10)}: mint failed (${o.note}).` });
    return o;
  }
  o.state = "minted"; o.mintedAt = d.now(); o.note = why === "late" ? "minted after its backing landed" : undefined;
  await d.save(o);
  return o;
}

/** The route B worker opened this order's box: remember which box and message carry its backing. */
export async function linkBacking(d: KeeperDeps, hash: string, box: string, messageId?: string): Promise<MfOrder | null> {
  const o = await d.load(hash);
  if (!o) return null;
  if (o.box && o.box.toLowerCase() !== box.toLowerCase()) {
    await d.alarm({ key: `mf:box:${hash}`, level: "page", text: `Instant order ${hash.slice(0, 10)}: two different boxes (${o.box}, ${box}).` });
    return o;
  }
  o.box = box;
  if (messageId) o.messageId = messageId;
  await d.save(o);
  return o;
}

/** The order's own delivery reached the vault (`delivered` raw S-, from route B's Bought event and the Starknet
 *  delivery of `messageId`). Records income or shortfall, mints if still owed, then converts to plain S-. */
export async function onDelivered(d: KeeperDeps, hash: string, delivered: bigint, px6: bigint): Promise<MfOrder | null> {
  let o = await d.load(hash);
  if (!o) return null;
  if (o.state === "converted" || o.state === "pay_mismatch" || o.state === "quoted") return o;
  if (o.delivered === undefined) {
    const inc = orderIncome({ shares: BigInt(o.shares), delivered, px6, decimals: o.decimals });
    o.delivered = String(delivered); o.backedAt = d.now(); o.incomeShares = String(inc.shares); o.incomeUsd6 = String(inc.usd6);
    await d.save(o);
    if (inc.shortfall) await d.alarm({ key: `mf:short:${hash}`, level: "warn", text: `Instant order ${hash.slice(0, 10)} delivered ${-inc.shares} raw S- short of what was minted (about $${Number(-inc.usd6) / 1e6}). Owner covers by sending S- to the vault.` });
  }
  if (o.state === "owed" || o.state === "paid") {
    o = await mintNow(d, o, "late");
    if (o.state !== "minted") return o;
  }
  if (o.state === "minted") { o.state = "backed"; await d.save(o); }
  return convertOrder(d, o);
}

/** Converts the buyer's instant shares to plain S- (only after this order's backing landed). */
export async function convertOrder(d: KeeperDeps, o: MfOrder): Promise<MfOrder> {
  if (o.state !== "backed") return o;
  const v = await d.view(o).catch(() => null);
  if (!v || v.paused || v.held < BigInt(o.shares)) return o; // the vault is short or unread: wait (the watchdog pages on age)
  try {
    o.convertTx = await d.sendMinter([convertCall(o.vault, o.orderId, BigInt(o.shares))]);
  } catch (e) {
    o.note = `convert failed: ${String((e as Error)?.message ?? e).slice(0, 120)}`;
    await d.save(o);
    return o;
  }
  o.state = "converted"; o.convertedAt = d.now();
  await d.save(o);
  return o;
}
