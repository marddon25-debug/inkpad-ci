import "server-only";
// STARKStock instant buy ("mint-first"): the LIVE deps for stockMintFirstGate / Keeper / Watch. Only stockMintFirstHooks.ts
// loads it, on demand, past the server flag (docs/STOCK_MINT_FIRST_PATCH_PLAN.md), and every entry is inert unless
// STARKNET_STOCK_MINT_FIRST=1, lib/starknet/stockMintFirst.json names vaults and a minter, and this process has the
// minter role with its key. Keys are named here only by env name (STOCK_MF_SN_ACCOUNT, STOCK_MF_SN_KEY); this code
// never logs or stores them. Route B's own rule is reused unchanged: newOrdersProblem("buy", liveOrderGate(config)).
import { Account, RpcProvider, hash } from "starknet";
import CONFIG_JSON from "../../starknet/stockMintFirst.json";
import { MF, decodeVault, parseMintFirstConfig, paymentMatches, serverFlagOn, sharesUsd6, type MintFirstConfig, type MintFirstVault, type SnCall, type VaultView } from "../../starknet/stockMintFirst";
import { sessionProblem } from "../../starknet/stockFast";
import { kvLoad, kvSave } from "../kv";
import { snCall, snRpc, starknetNodes } from "./rpc";
import { referenceLive } from "./stockFastLive";
import { parseEventLogs, type Hex } from "viem";
import { boxAbi } from "../../starknet/stockRouteBAbi";
import { liveOrderGate, newOrdersProblem, notifySilence } from "./stockRouteBGuard";
import { stockRouteBConfig } from "./stockRouteB";
import { rhClient, snTxStatus } from "./stockRouteBRelay";
import type { GateDeps } from "./stockMintFirstGate";
import type { KeeperDeps, MfOrder } from "./stockMintFirstKeeper";

const TTL_S = 30 * 86_400;
const okey = (h: string) => `smf:order:${h.toLowerCase()}`;
const OPEN_KEY = "smf:open";

export function mintFirstConfig(): MintFirstConfig | null {
  const r = parseMintFirstConfig(CONFIG_JSON);
  return "config" in r ? r.config : null;
}
export const mintFirstOn = () => serverFlagOn(process.env) && mintFirstConfig() !== null && stockRouteBConfig() !== null;
const hasMinterRole = () => (process.env.STOCK_MF_ROLE || "").split(",").map((x) => x.trim()).includes("minter");
const minterReady = () => hasMinterRole() && !!(process.env.STOCK_MF_SN_ACCOUNT || "").trim() && !!(process.env.STOCK_MF_SN_KEY || "").trim() && process.env.STOCK_MF_KILL !== "1";

export async function readVault(v: MintFirstVault): Promise<VaultView | null> {
  try {
    const [c, b, r, s] = await Promise.all([snCall(v.vault, "config"), snCall(v.vault, "backing"), snCall(v.vault, "room"), snCall(v.vault, "unbacked_since")]);
    return decodeVault(c, b, r, s);
  } catch {
    return null;
  }
}
async function livePx6(v: MintFirstVault): Promise<{ px6: bigint; at: number } | null> {
  const r = await referenceLive({ ticker: v.ticker }).catch(() => null);
  if (!r || !(r.usd > 0) || r.sources < 2) return null;
  return { px6: BigInt(Math.round(r.usd * 1e6)), at: r.at };
}

export async function loadOrder(h: string) { return kvLoad<MfOrder | null>(okey(h), null); }
export async function saveOrder(o: MfOrder) {
  await kvSave(okey(o.hash), o, TTL_S);
  const open = await kvLoad<string[]>(OPEN_KEY, []);
  const keep = o.state !== "converted";
  const next = keep ? [o.hash, ...open.filter((x) => x !== o.hash)] : open.filter((x) => x !== o.hash);
  await kvSave(OPEN_KEY, next.slice(0, 500), TTL_S);
}
export async function openOrders(): Promise<MfOrder[]> {
  const ids = await kvLoad<string[]>(OPEN_KEY, []);
  return (await Promise.all(ids.map(loadOrder))).filter((x): x is MfOrder => !!x);
}

async function totalUnbackedUsd6(cfg: MintFirstConfig): Promise<bigint | null> {
  let t = 0n;
  for (const v of cfg.vaults) {
    const [view, p] = await Promise.all([readVault(v), livePx6(v)]);
    if (!view || !p) return null;
    t += sharesUsd6(view.unbacked, p.px6, v.decimals);
  }
  return t;
}

export function liveGateDeps(): GateDeps | null {
  const cfg = mintFirstConfig(), b = stockRouteBConfig();
  if (!cfg || !b) return null;
  return {
    now: () => Date.now(),
    flagOn: mintFirstOn,
    vaultFor: (t) => cfg.vaults.find((v) => v.ticker === t) ?? null,
    gate: () => newOrdersProblem("buy", liveOrderGate(b)),
    marketProblem: () => sessionProblem("buy", Date.now()),
    price: livePx6,
    view: readVault,
    minter: () => cfg.minter,
    totalUnbackedUsd6: () => totalUnbackedUsd6(cfg),
    oldestOpenMs: async () => {
      const now = Date.now();
      const ages = (await openOrders()).filter((o) => o.state === "minted" && o.mintedAt).map((o) => now - o.mintedAt!);
      return ages.length ? Math.max(...ages) : 0;
    },
    canMint: minterReady,
  };
}

let sendChain: Promise<unknown> = Promise.resolve();
async function sendMinter(cfg: MintFirstConfig, calls: SnCall[]): Promise<string> {
  const go = async () => {
    if (!minterReady()) throw new Error("minter not configured");
    const address = (process.env.STOCK_MF_SN_ACCOUNT || "").trim(), signer = (process.env.STOCK_MF_SN_KEY || "").trim();
    if (BigInt(address) !== BigInt(cfg.minter)) throw new Error("minter account is not the pinned minter");
    const acct = new Account({ provider: new RpcProvider({ nodeUrl: starknetNodes()[0] }), address, signer });
    const r = await acct.execute(calls);
    const tx = r.transaction_hash;
    for (let i = 0; i < 60; i++) {
      const st = await snTxStatus(tx).catch(() => null);
      if (st === "success") return tx;
      if (st === "reverted") throw new Error(`reverted ${tx}`);
      await new Promise((res) => setTimeout(res, 1_000));
    }
    throw new Error(`no receipt for ${tx}`);
  };
  const r = sendChain.then(go, go);
  sendChain = r.catch(() => {});
  return r;
}

async function paymentOk(o: MfOrder, tx: string): Promise<boolean | null> {
  if (!o.payCalls?.length) return false;
  const st = await snTxStatus(tx).catch(() => null);
  if (st === null) return null;
  if (st === "reverted") return false;
  const t = await snRpc<{ sender_address?: string; calldata?: string[] }>("starknet_getTransactionByHash", { transaction_hash: tx }).catch(() => null);
  if (!t?.sender_address || !t.calldata) return null;
  return paymentMatches({ sender: t.sender_address, buyer: o.buyer, calldata: t.calldata, expected: o.payCalls, selectorOf: (n) => hash.getSelectorFromName(n) });
}

export function liveKeeperDeps(alarm: KeeperDeps["alarm"]): KeeperDeps | null {
  const cfg = mintFirstConfig(), b = stockRouteBConfig();
  if (!cfg || !b || !mintFirstOn()) return null;
  return {
    now: () => Date.now(),
    load: loadOrder,
    save: saveOrder,
    paymentOk,
    view: (o) => { const v = cfg.vaults.find((x) => x.ticker === o.ticker && BigInt(x.vault) === BigInt(o.vault)); return v ? readVault(v) : Promise.resolve(null); },
    gate: () => newOrdersProblem("buy", liveOrderGate(b)),
    sendMinter: (calls) => sendMinter(cfg, calls),
    alarm,
  };
}

/** The watchdog's reads, for mintFirstWatch. */
export async function liveWatchInput() {
  const cfg = mintFirstConfig();
  if (!cfg) return null;
  const vaults = await Promise.all(cfg.vaults.map(async (v) => ({ v, view: await readVault(v), px6: (await livePx6(v))?.px6 ?? null })));
  return { now: Date.now(), minter: cfg.minter, vaults, orders: await openOrders() };
}

/** The live price of a configured stock (two sources or none). */
export async function pxFor(ticker: string): Promise<bigint | null> {
  const v = mintFirstConfig()?.vaults.find((x) => x.ticker === ticker);
  return v ? ((await livePx6(v))?.px6 ?? null) : null;
}

/** The stock the box sent to Starknet in its Bought event (the same decimals on both sides). null = unread. */
export async function boughtSent(tx: string, box: string): Promise<bigint | null> {
  try {
    const rc = await rhClient().getTransactionReceipt({ hash: tx as Hex });
    const ev = parseEventLogs({ abi: boxAbi, logs: rc.logs, eventName: "Bought", strict: false }).find((l) => l.address.toLowerCase() === box.toLowerCase());
    const sent = (ev?.args as { sent?: bigint } | undefined)?.sent;
    return typeof sent === "bigint" ? sent : null;
  } catch {
    return null;
  }
}

/** Instant alarms: the same log line and webhook as route B's own (STOCK_ROUTE_B_ALERT_URL). */
export async function alarm(a: { key: string; level: "page" | "warn" | "info"; text: string }): Promise<void> {
  await notifySilence("instant", { key: a.key, level: a.level === "info" ? "warn" : a.level, text: a.text }).catch(() => {});
}

export { MF };
