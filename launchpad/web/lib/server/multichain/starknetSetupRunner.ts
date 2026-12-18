import "server-only";
// The automatic Starknet market setup, server side: builds the order (the creator, prices and fees read here, never
// taken from the browser), keeps the job in KV, claims the payment once, and runs lib/multichain/starknetSetup.ts
// with the platform's setup keys (Fly secrets; OFF unless they are set). Every call resumes the job where it stopped;
// one runner per token at a time (a KV claim with a TTL).
import { parseAbi, type Address } from "viem";
import { kvClaim, kvClaimOwner, kvLoad, kvSave, kvUnclaim } from "../kv";
import { clientsFor } from "../client";
import { getToken } from "../read";
import { quoteUsd } from "../starknet/prices";
import { starknetNodes } from "../starknet/rpc";
import { CHAINS } from "../../chains";
import { STARKNET_WARP } from "../../multichain/starknet";
import { STRK } from "../../starknet/constants";
import { marketFeeProblem } from "../../multichain/marketFee";
import { newSetupJob, publicError, quoteStarknetSetup, setupMessage, runSetup, setupStatus, MAX_INVENTORY_USD, MIN_INVENTORY_USD, PUSH_DAYS_CHOICES, type Chain, type MarketFeeChoice, type SetupJob, type SetupOrder } from "../../multichain/starknetSetup";
import { setupDrivers, type PoolKey, type SetupDriverConfig } from "./starknetSetupDrivers";
import { upsertMarket } from "./marketRegistry";

type Net = "mainnet" | "testnet";
const SUFFIX: Record<Net, string> = { mainnet: "MAINNET", testnet: "SEPOLIA" };
const env = (k: string) => process.env[k]?.trim() || "";
const HOME_OF: Record<Net, { chainId: number; domain: number }> = { mainnet: { chainId: 5042, domain: 5042 }, testnet: { chainId: 5042002, domain: 5042002 } };
// the UniPad v4 venue (keyOf(token) -> the launch's pool key); testnet: MULTICHAIN_HOME_VENUE_TESTNET
const VENUE: Record<Net, string> = { mainnet: "0x5acC37E70b1eBbc567260470d3762960703323a5", testnet: "" };
const ARC = { usdc: "0x3600000000000000000000000000000000000000", permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3", router: "0x4fcA4a51Ab4F23A7447b3284fBd7D73289A89Fb1" } as const;
const VKEY = parseAbi(["function keyOf(address token) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks))"]);
const DYN = parseAbi(["function buyFeeBps(address token) view returns (uint256, uint256)", "function sellFeeBps(address token) view returns (uint256, uint256)"]);

/** The setup's configuration for a net, or why it is off. Secrets: MULTICHAIN_SETUP_ARC_KEY (both nets),
 *  MULTICHAIN_SETUP_STARKNET_{ACCOUNT,KEY}_<NET>, MULTICHAIN_STARKNET_EXT_CLASS_<NET>, MULTICHAIN_STARKNET_{PUSHER,
 *  GUARDIAN}_<NET>, MULTICHAIN_KEEPER_ARC_<NET>; optional MULTICHAIN_STARKNET_RPC_<NET>, MULTICHAIN_HOME_VENUE_<NET>. */
export function setupConfig(net: Net): { ok: true; cfg: Omit<SetupDriverConfig, "register">; keeper: string; chainKey: string } | { ok: false; why: string } {
  const s = SUFFIX[net];
  const need = ["MULTICHAIN_SETUP_ARC_KEY", `MULTICHAIN_SETUP_STARKNET_ACCOUNT_${s}`, `MULTICHAIN_SETUP_STARKNET_KEY_${s}`, `MULTICHAIN_STARKNET_EXT_CLASS_${s}`, `MULTICHAIN_STARKNET_PUSHER_${s}`, `MULTICHAIN_STARKNET_GUARDIAN_${s}`, `MULTICHAIN_KEEPER_ARC_${s}`, `MULTICHAIN_KEEPER_HEALTH_URL_${s}`];
  const missing = need.filter((k) => !env(k));
  if (missing.length) return { ok: false, why: `Automatic Starknet setup isn't configured on this server (${missing.length} settings missing).` };
  const home = HOME_OF[net];
  const chain = CHAINS.find((c) => c.chainId === home.chainId);
  if (!chain) return { ok: false, why: "This server doesn't serve the home chain." };
  const venue = env(`MULTICHAIN_HOME_VENUE_${s}`) || VENUE[net];
  if (!venue) return { ok: false, why: "No home venue configured." };
  const pc = clientsFor(chain.key).publicClient;
  const poolKey = async (token: Address): Promise<PoolKey> => {
    const k = await pc.readContract({ address: venue as Address, abi: VKEY, functionName: "keyOf", args: [token] });
    return { currency0: k.currency0, currency1: k.currency1, fee: Number(k.fee), tickSpacing: Number(k.tickSpacing), hooks: k.hooks };
  };
  return {
    ok: true,
    chainKey: chain.key,
    keeper: env(`MULTICHAIN_KEEPER_ARC_${s}`),
    cfg: {
      keeperHealthUrl: env(`MULTICHAIN_KEEPER_HEALTH_URL_${s}`),
      home: { chainId: home.chainId, rpc: chain.rpcUrl, key: env("MULTICHAIN_SETUP_ARC_KEY") as `0x${string}`, usdc: ARC.usdc, permit2: ARC.permit2, router: ARC.router, routerV2: env(`MULTICHAIN_HOME_ROUTER_V1_${s}`) !== "1", poolKey },
      starknet: {
        net: STARKNET_WARP[net],
        rpc: env(`MULTICHAIN_STARKNET_RPC_${s}`) || (net === "mainnet" ? starknetNodes()[0] : "https://starknet-sepolia-rpc.publicnode.com"),
        account: env(`MULTICHAIN_SETUP_STARKNET_ACCOUNT_${s}`), key: env(`MULTICHAIN_SETUP_STARKNET_KEY_${s}`),
        extClass: env(`MULTICHAIN_STARKNET_EXT_CLASS_${s}`), pusher: env(`MULTICHAIN_STARKNET_PUSHER_${s}`), guardian: env(`MULTICHAIN_STARKNET_GUARDIAN_${s}`),
      },
    },
  };
}

/** Where the creator pays (the setup account on the home chain), or null when the setup is off. */
export async function setupPayTo(): Promise<string | null> {
  const k = env("MULTICHAIN_SETUP_ARC_KEY");
  if (!k) return null;
  const { privateKeyToAccount } = await import("viem/accounts");
  return privateKeyToAccount(k as `0x${string}`).address;
}

export async function currentQuote(inventoryUsd?: number, pushDays?: number) {
  const strkUsd = await quoteUsd(STRK.address, 18);
  return quoteStarknetSetup({ strkUsd, inventoryUsd, pushDays });
}

const jobKey = (net: Net, home: number, token: string) => `multichain:setup:v1:${net}:${home}:${token.toLowerCase()}`;
export const loadJob = (net: Net, home: number, token: string) => kvLoad<SetupJob | null>(jobKey(net, home, token), null);

export interface SetupRequest {
  net: Net;
  token: string;
  copy: string;
  creatorStarknet: string;
  payTx: string;
  fee: MarketFeeChoice;
  inventoryUsd: number;
  pushDays: number;
  signature: string; // the token's creator signs setupMessage(this request) with their home-chain wallet
}

const hex = (s: string, n?: number) => (n ? new RegExp(`^0x[0-9a-fA-F]{${n}}$`) : /^0x[0-9a-fA-F]{1,64}$/).test(s);

/** Create the job (first call: checks everything, claims the payment) or return the existing one. */
export async function startSetup(r: SetupRequest): Promise<{ job: SetupJob } | { error: string; status: number }> {
  if (r.net !== "mainnet" && r.net !== "testnet") return { error: "Unknown network.", status: 400 };
  if (!hex(r.token, 40) || !hex(r.copy) || !hex(r.creatorStarknet) || !hex(r.payTx, 64)) return { error: "Bad address or transaction hash.", status: 400 };
  const c = setupConfig(r.net);
  if (!c.ok) return { error: c.why, status: 503 };
  const home = HOME_OF[r.net];
  const existing = await loadJob(r.net, home.chainId, r.token);
  // a job is replaced only while its payment never verified (a wrong or unconfirmed payment must not block the token)
  if (existing && !(existing.steps.pay.state === "failed" && existing.order.payTx.toLowerCase() !== r.payTx.toLowerCase())) return { job: existing };
  if (!(r.inventoryUsd >= MIN_INVENTORY_USD && r.inventoryUsd <= MAX_INVENTORY_USD)) return { error: `Inventory is $${MIN_INVENTORY_USD}-${MAX_INVENTORY_USD} a side.`, status: 400 };
  if (!(PUSH_DAYS_CHOICES as readonly number[]).includes(r.pushDays)) return { error: `The price feed runs ${PUSH_DAYS_CHOICES.join(", ")} days.`, status: 400 };

  // everything the market is built from is read here, not taken from the browser
  const summary = await getToken(c.chainKey, r.token);
  if (!summary?.creator) return { error: "Not a token this server knows.", status: 404 };
  const pc0 = clientsFor(c.chainKey).publicClient;
  const { signature, ...unsigned } = r;
  const signed = /^0x[0-9a-fA-F]+$/.test(signature ?? "")
    && (await pc0.verifyMessage({ address: summary.creator as Address, message: setupMessage(unsigned), signature: signature as `0x${string}` }).catch(() => false));
  if (!signed) return { error: "Only the token's creator can start its Starknet setup (sign the request with the creator's wallet).", status: 403 };
  if (!(summary.priceUsd > 0)) return { error: "No price for the token yet.", status: 409 };
  const key = await c.cfg.home.poolKey(r.token as Address);
  const pc = clientsFor(c.chainKey).publicClient;
  const [[pb, cb], [ps, cs]] = await Promise.all(["buyFeeBps", "sellFeeBps"].map((fn) => pc.readContract({ address: key.hooks, abi: DYN, functionName: fn as "buyFeeBps", args: [r.token as Address] })));
  const arcSideBps = Math.max(Number(pb + cb), Number(ps + cs));
  const feeWhy = marketFeeProblem(r.fee, arcSideBps);
  if (feeWhy) return { error: feeWhy, status: 400 };
  const quote = await currentQuote(r.inventoryUsd, r.pushDays);
  const order: SetupOrder = {
    net: r.net, home: home.chainId, token: r.token.toLowerCase(), copy: r.copy, creator: summary.creator, creatorStarknet: r.creatorStarknet,
    payTx: r.payTx, fee: r.fee, inventoryUsd: quote.inventoryUsd, pushDays: quote.pushDays, quote,
    homeDomain: home.domain, tokenUsd: summary.priceUsd, homeKey: key, quoteDecimals: key.currency0.toLowerCase() === ARC.usdc.toLowerCase() || key.currency1.toLowerCase() === ARC.usdc.toLowerCase() ? 6 : 18, arcSideBps,
  };
  // the payment is checked before anything is saved or claimed, then claimed once (one payment pays for one market)
  const payWhy = await setupDrivers({ ...c.cfg, register: async () => undefined }).verifyPayment(order).catch((e) => publicError(e));
  if (payWhy) return { error: payWhy, status: 402 };
  const k = jobKey(r.net, home.chainId, r.token);
  if (!(await kvClaim(`multichain:setup:paid:${r.payTx.toLowerCase()}`, k))) return { error: "That payment already paid for another setup.", status: 409 };
  const job = newSetupJob(order);
  await kvSave(k, job);
  return { job };
}

/** Run the job forward once (at most one runner per token). Fire-and-forget from the route; the next poll resumes. */
export async function resumeSetup(net: Net, home: number, token: string, opts: { waitMs?: number } = {}): Promise<SetupJob | null> {
  const k = jobKey(net, home, token);
  const peek = await kvLoad<SetupJob | null>(k, null);
  if (!peek || setupStatus(peek) === "done") return peek;
  const c = setupConfig(net);
  if (!c.ok) return peek;
  const id = `run-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const lock = `${k}:lock`;
  if (!(await kvClaim(lock, id, 1_800))) return peek; // someone else is running it (a pass is bounded well under this)
  try {
    // read the job only once the lock is ours: a copy read before it may be a pass behind (REVIEW: stale-job race)
    const job = await kvLoad<SetupJob | null>(k, null);
    if (!job || setupStatus(job) === "done") return job;
    // every save (and so every send: a step saves its nonce right before broadcasting) checks the lock is still ours
    const save = async (j: SetupJob) => {
      if ((await kvClaimOwner(lock)) !== id) throw new Error("another run took over this setup");
      await kvSave(k, j);
    };
    // one sender at a time per account: jobs for other tokens sign from the same keys
    const withSender = async <T,>(chain: Chain, f: () => Promise<T>): Promise<T> => {
      const sk = `multichain:setup:sender:${net}:${chain}`;
      for (const until = Date.now() + 120_000; !(await kvClaim(sk, id, 300));) {
        if (Date.now() > until) throw new Error("the setup account is busy with another market; retrying later");
        await new Promise((r) => setTimeout(r, 500));
      }
      try {
        return await f();
      } finally {
        await kvUnclaim(sk, id);
      }
    };
    const d = setupDrivers({
      ...c.cfg,
      register: async (e) => upsertMarket({
        kind: "starknet", chainId: c.cfg.starknet.net.domain, pool: e.ext as Address, copy: e.order.copy as Address, home: e.order.home,
        homeToken: e.order.token as Address, native: "STRK", fromBlock: e.fromBlock, testnet: e.order.net === "testnet", keeper: c.keeper as Address,
        status: e.status, limits: { maxAgeS: e.maxAgeS }, homeKey: e.order.homeKey,
      }),
    });
    return await runSetup(job, d, { save, withSender, waitMs: opts.waitMs ?? 90_000 });
  } finally {
    await kvUnclaim(lock, id);
  }
}

/** What an owner-run Starknet market (/owner/starknet-market) is built from, read here, not taken from the browser:
 *  the token's home price, its home pool, the pool's larger side fee, STRK's price. Needs no setup secrets. */
export async function homeFacts(token: string): Promise<{ tokenUsd: number; arcSideBps: number; strkUsd: number; homeKey: PoolKey; quoteDecimals: number } | { error: string }> {
  if (!hex(token, 40)) return { error: "Not a token address." };
  const chain = CHAINS.find((c) => c.chainId === HOME_OF.mainnet.chainId);
  if (!chain) return { error: "This server doesn't serve Arc." };
  const pc = clientsFor(chain.key).publicClient;
  const [summary, k, strkUsd] = await Promise.all([
    getToken(chain.key, token).catch(() => null),
    pc.readContract({ address: VENUE.mainnet as Address, abi: VKEY, functionName: "keyOf", args: [token as Address] }).catch(() => null),
    quoteUsd(STRK.address, 18).catch(() => 0),
  ]);
  // the index's price, else the live watcher's (its launcher read: a token with no trades indexed yet still has a price)
  const { conditionQuote } = await import("../live/conditions");
  const tokenUsd = summary?.priceUsd && summary.priceUsd > 0 ? summary.priceUsd : await conditionQuote(chain.key, token, 15_000).then((q) => Number(q?.priceUsd) || 0).catch(() => 0);
  if (!(tokenUsd > 0)) return { error: "No price for the token on Arc yet." };
  if (!k || /^0x0{40}$/i.test(k.hooks)) return { error: "The token has no Arc pool on UniPad's venue." };
  if (!(strkUsd > 0)) return { error: "No STRK price right now." };
  const [[pb, cb], [ps, cs]] = await Promise.all(["buyFeeBps", "sellFeeBps"].map((fn) => pc.readContract({ address: k.hooks, abi: DYN, functionName: fn as "buyFeeBps", args: [token as Address] })));
  const homeKey: PoolKey = { currency0: k.currency0, currency1: k.currency1, fee: Number(k.fee), tickSpacing: Number(k.tickSpacing), hooks: k.hooks };
  const usdc = (a: string) => a.toLowerCase() === ARC.usdc.toLowerCase();
  return { tokenUsd, arcSideBps: Math.max(Number(pb + cb), Number(ps + cs)), strkUsd, homeKey, quoteDecimals: usdc(homeKey.currency0) || usdc(homeKey.currency1) ? 6 : 18 };
}
