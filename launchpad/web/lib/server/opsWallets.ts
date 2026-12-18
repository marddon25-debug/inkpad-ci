import "server-only";
import { privateKeyToAccount } from "viem/accounts";
import { type Address, type Hex } from "viem";
import { kvLoad, kvMutate, KV_ENABLED } from "./kv";
import { clientsFor } from "./client";
import { RH_RPC_HOSTS } from "./mirrors";
import { snCall, snRpc } from "./starknet/rpc";
import { fastKey, relayerKey } from "./mirrorFast";
import { sendPush } from "./push/push";
import { PLATFORM_OWNER } from "./verify";
import { FAST_SIGNER, COSIGNER, GUARDIAN, OWNER } from "../mirrorsDeploy";
import { BUNDLE_FEE_WALLET } from "../arcWalletBundle";
import { addSnapshot, assess, burnOf, crossings, roundUp, type Snapshot } from "../opsWallets/core";

// Every wallet the platform runs that spends gas (owner 2026-11-02): where it is, what it holds, what it burned in
// 24 h / 7 d (measured from hourly balance + nonce snapshots, lib/opsWallets/core.ts), how long it lasts and what to
// send. Addresses only: a hot key's ADDRESS is derived here and the key itself never leaves this function's scope.
// Alerts: once per threshold crossing, to the owner's web push (the account alerts channel) and Telegram when
// OPS_TELEGRAM_BOT_TOKEN + OPS_TELEGRAM_CHAT_ID are set.

type ChainId = "arc" | "robinhood" | "starknet";
const CHAINS: Record<ChainId, { label: string; unit: string; decimals: number; step: bigint; explorer: string }> = {
  arc: { label: "Arc", unit: "USDC", decimals: 18, step: 10n ** 17n, explorer: "https://arc.etherscan.io/address/" },
  robinhood: { label: "Robinhood Chain", unit: "ETH", decimals: 18, step: 10n ** 15n, explorer: "https://robinhoodchain.blockscout.com/address/" },
  starknet: { label: "Starknet", unit: "STRK", decimals: 18, step: 10n ** 18n, explorer: "https://voyager.online/contract/" },
};
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const u = (v: string, d = 18) => { const [i, f = ""] = v.split("."); return BigInt(i + f.padEnd(d, "0").slice(0, d)); };

type Leg = { chain: ChainId; floor: bigint; target: bigint };
interface Wallet {
  id: string;
  label: string;
  role: string;
  /** where it runs: the site's servers (Fly) or the ops Mac */
  host: "Fly" | "Mac";
  address: string | null;
  /** chains it pays gas on; empty = it only signs (shown, never refilled) */
  legs: Leg[];
  /** a signer that holds no gas: the chain its balance is shown on */
  showOn?: ChainId;
  /** why it is listed with no address (key not set on this server) */
  missing?: string;
}

function evmFromKey(raw: string | null | undefined): Address | null {
  const k = (raw ?? "").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(k)) return null;
  try { return privateKeyToAccount(k as Hex).address; } catch { return null; }
}
const envKey = (name: string) => evmFromKey(process.env[name]);

function registry(): Wallet[] {
  const relayer = evmFromKey(relayerKey());
  const sn = (process.env.STARKNET_KEEPER_ADDRESS ?? "").trim();
  const list: Wallet[] = [
    { id: "pair-buyer", label: "Pair-buy keeper", role: "Runs each one-signature Uni-stock pair buy (PairBuyIntentFactory.execute); paid a tip per buy.", host: "Fly",
      address: envKey("PAIR_BUYER_KEEPER_KEY"), missing: "PAIR_BUYER_KEEPER_KEY", legs: [{ chain: "arc", floor: u("0.5"), target: u("2") }] },
    { id: "dividend-keeper", label: "Dividend auto-payout keeper", role: "Pushes holders' dividends to them (claimFor) every hour.", host: "Fly",
      address: envKey("DIVIDEND_KEEPER_KEY"), missing: "DIVIDEND_KEEPER_KEY", legs: [{ chain: "arc", floor: u("0.25"), target: u("2") }] },
    { id: "mirror-relayer", label: "Uni-stock relayer", role: "Delivers instant Uni-stock buys on Arc and sends the sells on Robinhood Chain (queue executor).", host: "Fly",
      address: relayer, missing: "MIRROR_RELAYER_KEY", legs: [{ chain: "arc", floor: u("1"), target: u("5") }, { chain: "robinhood", floor: u("0.002"), target: u("0.01") }] },
    { id: "starknet-keeper", label: "Starknet keeper", role: "Starknet dividend payouts and keeper calls.", host: "Fly",
      address: /^0x[0-9a-fA-F]{1,64}$/.test(sn) ? sn : null, missing: "STARKNET_KEEPER_ADDRESS", legs: [{ chain: "starknet", floor: u("5"), target: u("25") }] },
    { id: "mirror-guardian", label: "Mirror guardian (watchdog)", role: "Pauses, freezes or revokes a signer the moment something looks wrong. Must always hold gas.", host: "Mac",
      address: GUARDIAN, legs: [{ chain: "arc", floor: u("0.5"), target: u("2") }, { chain: "robinhood", floor: u("0.001"), target: u("0.005") }] },
    { id: "mirror-price-keeper", label: "Mirror price keeper", role: "Reports every mirror's on-chain price and keeps its Arc pools on it (com.unipad.mirror-keeper's reporter key).", host: "Mac",
      address: "0xB55cb0ccf5b4A0C44BB51a057d883E6dB9888cD2", legs: [{ chain: "arc", floor: u("0.5"), target: u("3") }] },
    // signers: hold no gas, listed so every platform key is on one screen
    { id: "fast-signer", label: "Fast-mint signer (quorum 1/2)", role: "Signs instant-mint vouchers. Signs only, never pays gas.", host: "Fly", address: evmFromKey(fastKey()) ?? FAST_SIGNER, legs: [], showOn: "arc" },
    { id: "cosigner", label: "Cosigner (quorum 2/2)", role: "Independent co-signature on every instant voucher and sale (its own Fly app). Signs only.", host: "Fly", address: COSIGNER, legs: [], showOn: "arc" },
    { id: "quote-signer", label: "Mirror desk quote signer", role: "Signs desk quotes. Signs only.", host: "Fly", address: envKey("MIRROR_QUOTE_KEY"), missing: "MIRROR_QUOTE_KEY", legs: [], showOn: "arc" },
    { id: "alloc-signer", label: "Supply-aside permit signer", role: "Signs launch allocation permits. Signs only.", host: "Fly", address: envKey("ALLOC_SIGNER_KEY"), missing: "ALLOC_SIGNER_KEY", legs: [], showOn: "arc" },
  ];
  // Wallets this server can't know about (a keeper on another machine): OPS_WALLETS_EXTRA =
  // [{"id":"x","label":"…","address":"0x…","chains":[{"chain":"arc","floor":"0.5","target":"2"}]}]
  try {
    const extra = JSON.parse(process.env.OPS_WALLETS_EXTRA || "[]") as Array<{ id?: string; label?: string; role?: string; address?: string; chains?: Array<{ chain?: string; floor?: string; target?: string }> }>;
    for (const e of Array.isArray(extra) ? extra.slice(0, 20) : []) {
      if (!e?.id || !e.address || !/^[a-z0-9-]{2,40}$/.test(e.id) || list.some((w) => w.id === e.id)) continue;
      const legs = (e.chains ?? []).filter((c) => c.chain && c.chain in CHAINS).map((c) => ({ chain: c.chain as ChainId, floor: u(String(c.floor ?? "0")), target: u(String(c.target ?? c.floor ?? "0")) }));
      list.push({ id: e.id, label: String(e.label ?? e.id).slice(0, 60), role: String(e.role ?? "").slice(0, 160), host: "Mac", address: e.address, legs });
    }
  } catch { /* a malformed extra list adds nothing */ }
  return list;
}

async function evmRead(chain: "arc" | "robinhood", address: string): Promise<{ balance: bigint; nonce: number }> {
  if (chain === "arc") {
    const c = clientsFor("arc-mainnet").publicClient;
    const [balance, nonce] = await Promise.all([c.getBalance({ address: address as Address }), c.getTransactionCount({ address: address as Address })]);
    return { balance, nonce };
  }
  let last: unknown;
  for (const url of RH_RPC_HOSTS) {
    try {
      const call = async (method: string) => {
        const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [address, "latest"] }), signal: AbortSignal.timeout(6_000), cache: "no-store" });
        const j = (await r.json()) as { result?: string; error?: { message?: string } };
        if (!r.ok || typeof j.result !== "string") throw new Error(j.error?.message ?? `HTTP ${r.status}`);
        return BigInt(j.result);
      };
      const [balance, nonce] = await Promise.all([call("eth_getBalance"), call("eth_getTransactionCount")]);
      return { balance, nonce: Number(nonce) };
    } catch (e) { last = e; }
  }
  throw last instanceof Error ? last : new Error("Robinhood Chain did not answer");
}
async function starknetRead(address: string): Promise<{ balance: bigint; nonce: number | null }> {
  const [bal, nonce] = await Promise.all([snCall(STRK, "balanceOf", [address]), snRpc<string>("starknet_getNonce", ["latest", address]).catch(() => null)]);
  return { balance: BigInt(bal[0] ?? 0) + (BigInt(bal[1] ?? 0) << 128n), nonce: nonce ? Number(BigInt(nonce)) : null };
}
const readLeg = (chain: ChainId, address: string) => (chain === "starknet" ? starknetRead(address) : evmRead(chain, address));

export interface OpsLeg {
  chain: ChainId; chainLabel: string; unit: string; decimals: number;
  /** all amounts: decimal strings in the chain's smallest unit; null = unknown */
  balance: string | null; floor: string; spent24h: string | null; spent7d: string | null;
  ops24h: number | null; ops7d: number | null; perOp: string | null; dailyBurn: string | null;
  daysLeft: number | null; opsLeft: number | null; low: boolean; refill: string | null;
  historyHours: number; error: string | null; explorer: string;
}
export interface OpsWalletRow { id: string; label: string; role: string; host: "Fly" | "Mac"; address: string | null; signsOnly: boolean; missing: string | null; legs: OpsLeg[] }
export interface OpsWalletsBody {
  at: number; wallets: OpsWalletRow[];
  feeWallet: { address: string; arcUsdc: string | null };
  alerts: { push: boolean; telegram: boolean; owner: string; lowNow: string[] };
  noHotWallet: Array<{ label: string; why: string }>;
  /** true when the caller is not the owner: refill decisions, alert state and config hints are left out */
  redacted?: boolean;
}

/** What anyone may see: the on-chain facts (addresses, balances, measured burn). The refill decisions, which wallets are
 *  low right now, the alert channels and which settings are missing are the owner's (audit 2026-11-02 R4B-3: that was a
 *  ready list of which hot wallet to drain first). */
export function redactOpsWallets(b: OpsWalletsBody): OpsWalletsBody {
  return {
    ...b,
    redacted: true,
    wallets: b.wallets.map((w) => ({
      ...w, role: "", missing: null,
      legs: w.legs.map((l) => ({ ...l, floor: "0", low: false, refill: null, error: l.error ? "unread" : null })),
    })),
    alerts: { push: false, telegram: false, owner: b.alerts.owner, lowNow: [] },
    noHotWallet: [],
  };
}

/** The owner's wallet (or PLATFORM_OWNER) signed in on this request. */
export const isOpsOwner = (who: string | null): boolean => !!who && alertWallets().includes(who.toLowerCase());

const HISTORY_KEY = "ops-wallets:history";
// v2: v301 alerted PLATFORM_OWNER (the Safe) only; a fresh map re-sends any open crossing once to the owner's wallet
const ALERTED_KEY = "ops-wallets:alerted:v2";
type History = Record<string, Snapshot[]>;

let cache: { at: number; body: OpsWalletsBody } | null = null;
let inflight: Promise<OpsWalletsBody> | null = null;

/** The panel's data, cached 30 s across callers. */
export function opsWallets(): Promise<OpsWalletsBody> {
  if (cache && Date.now() - cache.at < 30_000) return Promise.resolve(cache.body);
  inflight ??= build().then((body) => { cache = { at: body.at, body }; return body; }).finally(() => { inflight = null; });
  return inflight;
}

async function build(): Promise<OpsWalletsBody> {
  const now = Date.now();
  const wallets = registry();
  const history = KV_ENABLED ? await kvLoad<History>(HISTORY_KEY, {}).catch(() => ({} as History)) : ({} as History);
  const fresh: Record<string, Snapshot> = {};
  const rows: OpsWalletRow[] = await Promise.all(wallets.map(async (w): Promise<OpsWalletRow> => {
    const legsIn: Leg[] = w.legs.length ? w.legs : w.showOn ? [{ chain: w.showOn, floor: 0n, target: 0n }] : [];
    const legs = await Promise.all(legsIn.map(async (l): Promise<OpsLeg> => {
      const c = CHAINS[l.chain];
      const base = { chain: l.chain, chainLabel: c.label, unit: c.unit, decimals: c.decimals, floor: l.floor.toString(), explorer: w.address ? c.explorer + w.address : "" };
      const empty = { balance: null, spent24h: null, spent7d: null, ops24h: null, ops7d: null, perOp: null, dailyBurn: null, daysLeft: null, opsLeft: null, low: false, refill: null, historyHours: 0 };
      if (!w.address) return { ...base, ...empty, error: `${w.missing ?? "key"} is not set on this server` };
      try {
        const r = await readLeg(l.chain, w.address);
        const id = `${w.id}:${l.chain}`;
        const snap: Snapshot = [now, r.balance.toString(), r.nonce];
        fresh[id] = snap;
        const burn = burnOf(history[id] ?? [], snap);
        if (!w.legs.length) return { ...base, ...empty, balance: r.balance.toString(), historyHours: Math.round(burn.coveredMs / 3_600_000), error: null };
        const a = assess(r.balance, burn, { floor: l.floor, target: l.target });
        return {
          ...base, balance: r.balance.toString(), spent24h: burn.spent24h?.toString() ?? null, spent7d: burn.spent7d?.toString() ?? null,
          ops24h: burn.ops24h, ops7d: burn.ops7d, perOp: a.perOp?.toString() ?? null, dailyBurn: a.dailyBurn?.toString() ?? null,
          daysLeft: a.daysLeft, opsLeft: a.opsLeft, low: a.low, refill: a.refill === null ? null : roundUp(a.refill, c.step).toString(),
          historyHours: Math.round(burn.coveredMs / 3_600_000), error: null,
        };
      } catch (e) {
        return { ...base, ...empty, error: e instanceof Error ? e.message.split("\n")[0].slice(0, 120) : "balance unread" };
      }
    }));
    return { id: w.id, label: w.label, role: w.role, host: w.host, address: w.address, signsOnly: !w.legs.length, missing: w.address ? null : w.missing ?? null, legs };
  }));
  // hourly snapshots, shared by every server (one blob, atomic)
  if (KV_ENABLED && Object.keys(fresh).length) {
    await kvMutate<History, void>(HISTORY_KEY, () => ({}), (h) => {
      for (const [id, s] of Object.entries(fresh)) h[id] = addSnapshot(h[id] ?? [], s);
      return { next: h, result: undefined };
    }).catch(() => {});
  }
  const feeArc = await clientsFor("arc-mainnet").publicClient.getBalance({ address: BUNDLE_FEE_WALLET }).catch(() => null);
  const lowNow = rows.flatMap((r) => r.legs.filter((l) => l.low).map((l) => `${r.id}:${l.chain}`));
  return {
    at: now, wallets: rows,
    feeWallet: { address: BUNDLE_FEE_WALLET, arcUsdc: feeArc === null ? null : feeArc.toString() },
    alerts: { push: true, telegram: telegramReady(), owner: OWNER, lowNow },
    noHotWallet: [
      { label: "Orders / SL-TP keeper", why: "Arms and flags orders only; every trade is signed by the user's own wallet." },
      { label: "Copytrade relay", why: "Relays signals; copies run in the follower's own tab and wallet." },
      { label: "Listing agent", why: "Template-based, no wallet and no paid API (owner rule)." },
      { label: "Price-alignment keeper", why: "Built, not deployed: add it here (OPS_WALLETS_EXTRA) when it gets its key." },
      { label: "Liquidation / hook keepers", why: "Run on the ops Mac with wallets you pick per run; add a standing one via OPS_WALLETS_EXTRA." },
    ],
  };
}

/** Who hears the alerts: the owner's own wallet (0xa627…4444, the one that connects on /owner and turns on browser
 *  alerts), plus PLATFORM_OWNER when it is a different signer (a Safe can't subscribe, but costs nothing to try). */
const alertWallets = (): string[] => [...new Set([OWNER, PLATFORM_OWNER].filter((a) => a && !/^0x0{40}$/.test(a)).map((a) => a.toLowerCase()))];

const telegramReady = () => !!(process.env.OPS_TELEGRAM_BOT_TOKEN && process.env.OPS_TELEGRAM_CHAT_ID);

const fmt = (v: string, d: number, unit: string) => {
  const n = Number(BigInt(v)) / 10 ** d;
  return `${n >= 1 ? n.toLocaleString("en-US", { maximumFractionDigits: 2 }) : n.toLocaleString("en-US", { maximumSignificantDigits: 3 })} ${unit}`;
};

/** One alert per crossing (several servers poll: the claim is the atomic store mutation). Returns how many sent. */
export async function opsWalletsAlertTick(): Promise<number> {
  const body = await opsWallets();
  if (!KV_ENABLED) return 0;
  const legs = body.wallets.flatMap((w) => w.legs.map((l) => ({ w, l, id: `${w.id}:${l.chain}` })));
  const lowNow = new Set(legs.filter((x) => x.l.low).map((x) => x.id));
  const unread = new Set(legs.filter((x) => x.l.balance === null).map((x) => x.id));
  const notify = await kvMutate<Record<string, number>, string[]>(ALERTED_KEY, () => ({}), (alerted) => {
    const c = crossings(lowNow, alerted, body.at, unread);
    return { next: c.next, result: c.notify };
  }).catch(() => [] as string[]);
  let sent = 0;
  for (const id of notify) {
    const x = legs.find((y) => y.id === id);
    if (!x) continue;
    const { w, l } = x;
    const text = `${w.label} on ${l.chainLabel} needs a refill: ${l.balance ? fmt(l.balance, l.decimals, l.unit) : "-"} left${l.daysLeft !== null ? ` (~${l.daysLeft.toFixed(1)} days)` : ""}. Send ${l.refill ? fmt(l.refill, l.decimals, l.unit) : "a top-up"} to ${w.address}.`;
    for (const to of alertWallets()) sent += await sendPush(to, { title: "UniPad: refill an ops wallet", body: text, url: "/launchpad/owner#ops-wallets", tag: `ops-${id}` });
    if (telegramReady()) {
      await fetch(`https://api.telegram.org/bot${process.env.OPS_TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(8_000),
        body: JSON.stringify({ chat_id: process.env.OPS_TELEGRAM_CHAT_ID, text: `⛽ ${text}`, disable_web_page_preview: true }),
      }).then((r) => { if (r.ok) sent++; }).catch(() => {});
    }
  }
  return sent;
}

