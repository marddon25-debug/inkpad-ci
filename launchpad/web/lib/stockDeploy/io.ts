"use client";
// STARKPad stock route B owner deploy console: the browser side. Chain reads (Robinhood RPC, Starknet RPC through this
// site's proxy or a fork URL), the raw EIP-1193 / Starknet wallet sends, and the per-step facts the pure machine
// (machine.mjs) gates on. Every check reuses the shared modules the CLI runs (snVerify, checkRelay, buildConfig) or
// the line-for-line port of forge's `check` (routeCheck). No key is ever read, asked for or stored here.
import { createPublicClient, defineChain, getAddress, getContractAddress, keccak256, parseAbi, parseAbiItem, type Abi, type Address, type Hex, type PublicClient } from "viem";
import { rhTransport } from "./rhTransport.mjs";
import { routeAddress, CREATE2_DEPLOYER, snHeadFact, snItemFact, chunkIds, planAccountFact, raiseFacts, unreadFact, WAVE2, WAVE3, relayFundFact } from "./machine.mjs";
import { hash as snHash, transaction as snTx } from "starknet";
import { withBase } from "@/lib/basePath";
import { snVerify } from "./snVerify.mjs";
import { routeCheck, maskCode } from "./routeCheck.mjs";
import { checkRelay, buildConfig, CHAIN_ID, USDG, SPY, LS_DEPOSITORY, KEEPER_FLOAT_WEI, SALE_SHARE_BPS_DEFAULT, KYBER, FEE_BPS_DEFAULT, MAX_LS_DEPOSIT_DEFAULT, USDG_CAPACITY, STOCK_CAP_CEILING, capacityFromAmountOut, DAY1_USD } from "./rhRoute.mjs";
/** USDG's raised release cap ($250,000/h, 6 dp): a queued loosen to anything else is red in the final check. */
const USDG_RAISE = capacityFromAmountOut("USDG", null, DAY1_USD) as bigint;
import { collisionCheck, felt, RH, V1 } from "./snPlan.mjs";

export type Artifacts = typeof import("@/lib/generated/stockDeployArtifacts.json");
export type Line = { ok: boolean | null; what: string; extra?: string };
export type Fact = { done: boolean; green: boolean; reason?: string; lines?: Line[]; wait?: boolean; retry?: boolean; provenAt?: string; webConfig?: string; unlockAt?: number };
export const RH_PUBLIC_RPCS = ["https://rpc.mainnet.chain.robinhood.com", "https://robinhood.drpc.org"];
const SYNTHETIC = BigInt("0x030e4a76333c45038320b6dcd0e2327eec72983de6e16513152d97277290dc7d");

/** A read that failed for a reason other than the chain's answer: rate limit, timeout, node or network trouble. */
const TRANSIENT = /unknown RPC error|429|rate|limit|timed? ?out|no answer|HTTP|fetch failed|network|throttled/i;
export interface Env {
  fork: boolean;
  rhRpcs: string[];
  snRpc: string | null; // null = this site's Starknet proxy (mainnet)
  artifacts: Artifacts;
}

export const rhChain = (urls: string[]) => defineChain({
  id: CHAIN_ID, name: "Robinhood Chain", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: urls } }, contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
});
export function rhClient(urls: string[]): PublicClient {
  return createPublicClient({ chain: rhChain(urls), batch: { multicall: { batchSize: 4096 } }, transport: rhTransport(urls) }) as PublicClient;
}

// ───────────────────────── Starknet reads ─────────────────────────
/** Per-request bound on the Starknet relay (2026-12-13: one hung request kept `reading` true, so the page sat on
 *  "reading the chain" after a confirmed step and the 10 s re-read never ran). A timeout is a failed read. */
export const SN_CALL_TIMEOUT_MS = 15_000;
export function snRpc(env: Env) {
  const url = env.snRpc ?? withBase("/api/starknet/rpc");
  return async (method: string, params: unknown): Promise<any> => {
    for (let k = 0; k < 4; k++) {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), cache: "no-store", signal: AbortSignal.timeout(SN_CALL_TIMEOUT_MS) });
      // 429 (rate) and 503 (the door's lane is busy, "busy - try again") are retried, never a failed read at once
      if (r.status === 429 || r.status === 503) { await new Promise((s) => setTimeout(s, 1500 * (k + 1))); continue; }
      const j = await r.json();
      if (j.error) throw Object.assign(new Error(`${method}: ${JSON.stringify(j.error).slice(0, 200)}`), { rpc: j.error });
      return j.result;
    }
    throw new Error("Starknet RPC throttled");
  };
}
export function snReads(env: Env) {
  const rpc = snRpc(env);
  const call = (to: string, fn: string, cd: (string | number | bigint)[] = []) =>
    rpc("starknet_call", { request: { contract_address: to, entry_point_selector: snHash.getSelectorFromName(fn), calldata: cd.map((x) => "0x" + BigInt(x).toString(16)) }, block_id: "latest" }) as Promise<string[]>;
  /** class hash, "0x0" when nothing is there; any other error throws (an unread address is never "free"). */
  const classAtStrict = async (a: string): Promise<bigint> => {
    try { return BigInt(await rpc("starknet_getClassHashAt", { block_id: "latest", contract_address: a })); } catch (e) {
      const err = (e as { rpc?: { code?: number } }).rpc;
      if (err && (err.code === 20 || /not found/i.test(JSON.stringify(err)))) return 0n;
      throw e;
    }
  };
  // sn-verify's own classAt: an error reads as "0x0" (the CLI's `.catch(() => "0x0")`)
  const classAt = (a: string) => rpc("starknet_getClassHashAt", { block_id: "latest", contract_address: a }).catch(() => "0x0");
  return { rpc, call, classAt, classAtStrict };
}
export async function waitSn(env: Env, txHash: string, timeoutMs = 240_000): Promise<{ ok: boolean; reason?: string; block?: number }> {
  const rpc = snRpc(env);
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = await rpc("starknet_getTransactionReceipt", { transaction_hash: txHash }).catch(() => null);
    if (r?.execution_status === "SUCCEEDED") return { ok: true, block: r.block_number };
    if (r?.execution_status === "REVERTED") return { ok: false, reason: `reverted: ${String(r.revert_reason ?? "").slice(0, 300)}` };
    await new Promise((s) => setTimeout(s, 2000));
  }
  return { ok: false, reason: "no receipt on the node this page reads (timeout): if the wallet sent it to another network, it is not here" };
}

// ───────────────────────── Robinhood reads ─────────────────────────
const LS_ABI = parseAbi(["function paused() view returns (bool)", "function getWhitelistedAddresses() view returns (address[])"]);
const COLL_ABI = parseAbi(["function owner() view returns (address)", "function interchainSecurityModule() view returns (address)", "function routers(uint32) view returns (bytes32)",
  "function destinationGas(uint32) view returns (uint256)", "function feeRecipient() view returns (address)", "function wrappedToken() view returns (address)", "function hook() view returns (address)"]);
const FACTORY_ABI = parseAbi(["function FACTORY() view returns (address)"]);

export function rhReads(c: PublicClient, A: Artifacts, route: Address) {
  const rd = <T,>(address: Address, abi: unknown, functionName: string, args: unknown[] = []) => c.readContract({ address, abi: abi as Abi, functionName, args }) as Promise<T>;
  const R = (fn: string, args: unknown[] = []) => rd<any>(route, A.abi.route, fn, args);
  const guardP = R("ISM") as Promise<Address>;
  const G = async (fn: string, args: unknown[] = []) => rd<any>(await guardP, A.abi.guard, fn, args);
  const RL = (relay: Address, fn: string, args: unknown[] = []) => rd<any>(relay, A.abi.relay, fn, args);
  const runtimeOf: Record<string, { size: number; immutables: number[][]; maskedKeccak: string }> = { route: A.route.runtime, guard: A.runtime.guard, buyBox: A.runtime.buyBox, sellBox: A.runtime.sellBox, homeBox: A.runtime.homeBox, relay: A.relay.runtime };
  const codeIs = async (a: Address, which: string) => {
    const want = runtimeOf[which];
    const code = (await c.getCode({ address: a })) ?? "0x";
    if ((code.length - 2) / 2 !== want.size || want.size === 0) return false;
    return keccak256(maskCode(code, want.immutables) as Hex) === want.maskedKeccak;
  };
  return {
    codeIs,
    hasCode: async (a: Address) => (((await c.getCode({ address: a })) ?? "0x").length > 2),
    mailbox: () => R("MAILBOX"), usdg: () => R("USDG"), collateralCodeHash: () => R("COLLATERAL_CODE_HASH"), maxFeeBps: () => R("MAX_FEE_BPS"), maxKeeperFee: () => R("MAX_KEEPER_FEE"),
    feeBps: () => R("feeBps"), feeRecipient: () => R("FEE_RECIPIENT"), keeper: (a: Address) => R("keeper", [getAddress(a)]), rescueDelay: () => R("RESCUE_DELAY"), rescueDelayEvm: () => R("RESCUE_DELAY_EVM"),
    exitGrace: () => R("EXIT_GRACE"), lsDepository: () => R("LS_DEPOSITORY"), maxLsDeposit: () => R("maxLsDeposit"), surplusMin: () => R("SURPLUS_MIN"), gasToStarknet: () => R("GAS_TO_STARKNET"),
    laneOn: (id: number) => R("laneOn", [id]), laneBuyImpl: async (id: number) => (await R("laneOf", [id])).buyImpl, venue: (id: number) => R("venue", [id]),
    owner: () => R("owner"), guardian: () => R("guardian"), pendingOwner: () => R("pendingOwner"), keepers: () => R("keepers"),
    buyImpl: () => R("BUY_IMPL"), sellImpl: () => R("SELL_IMPL"), homeImpl: () => R("HOME_IMPL"), ism: () => guardP,
    routeOf: (t: Address) => R("routeOf", [getAddress(t)]), routeCount: () => R("routeCount"), isRouter: (a: Address) => R("isRouter", [a]), backing: (t: Address) => R("backing", [getAddress(t)]),
    routerAddress: (code: Hex, token: Address) => R("routerAddress", [code, token]),
    gFactory: () => G("FACTORY"), gMailbox: () => G("MAILBOX"), gMaxPause: () => G("MAX_PAUSE"), gLoosenDelay: () => G("LOOSEN_DELAY"), gModuleType: () => G("moduleType"),
    gPaused: () => G("paused"), gPausedUntil: () => G("pausedUntil"), gLastExpect: () => G("lastExpect"), gReserveOpen: () => G("reserveOpen"), gExpectFloor: () => G("expectFloor"),
    gPendingOwner: () => G("pendingOwner"), gOwner: () => G("owner"), gGuardian: () => G("guardian"), gPauser: () => G("pauser"),
    gCapacityOf: (r: Address) => G("capacityOf", [r]), gWindow: async (r: Address) => (await G("bucket", [r]))[2], gSaleShareBps: (r: Address) => G("saleShareBps", [r]),
    gLoosenAt: async (r: Address) => (await G("pending", [r]))[2], gPending: async (r: Address) => (await G("pending", [r])) as readonly [bigint, bigint, bigint], gRegistered: (r: Address) => G("registered", [r]),
    lsPaused: () => rd<boolean>(LS_DEPOSITORY as Address, LS_ABI, "paused"), lsSolvers: () => rd<Address[]>(LS_DEPOSITORY as Address, LS_ABI, "getWhitelistedAddresses"),
    implFactory: (a: Address) => rd<Address>(a, FACTORY_ABI, "FACTORY"),
    relayRoute: (k: Address) => RL(k, "ROUTE"), relayOwner: (k: Address) => RL(k, "owner"), relayPendingOwner: (k: Address) => RL(k, "pendingOwner"), relayOperator: (k: Address, who: Address) => RL(k, "operator", [getAddress(who)]),
    coll: async (router: Address) => {
      const [owner, ism, sn, destinationGas, feeRecipient, wrappedToken, hook] = await Promise.all([
        rd<Address>(router, COLL_ABI, "owner"), rd<Address>(router, COLL_ABI, "interchainSecurityModule"), rd<Hex>(router, COLL_ABI, "routers", [358974494]),
        rd<bigint>(router, COLL_ABI, "destinationGas", [358974494]), rd<Address>(router, COLL_ABI, "feeRecipient"), rd<Address>(router, COLL_ABI, "wrappedToken"), rd<Address>(router, COLL_ABI, "hook")]);
      return { owner, ism, snRouter: BigInt(sn), destinationGas, feeRecipient, wrappedToken, hook };
    },
  };
}

// ───────────────────────── wallets (raw EIP-1193: exactly the shown transaction, nothing added) ─────────────────────────
export type Eip1193 = { request: (a: { method: string; params?: unknown[] }) => Promise<any> };
export const walletChainId = async (p: Eip1193) => Number(BigInt(await p.request({ method: "eth_chainId" })));
/** Does the wallet's node agree with the page's node? Same block hash at the wallet's latest block number. */
export async function walletNodeMatches(p: Eip1193, c: PublicClient): Promise<boolean> {
  try {
    const n = BigInt(await p.request({ method: "eth_blockNumber" }));
    const w = await p.request({ method: "eth_getBlockByNumber", params: ["0x" + n.toString(16), false] });
    for (let k = 0; k < 3; k++) {
      const b = await c.getBlock({ blockNumber: n }).catch(() => null);
      if (b) return String(b.hash).toLowerCase() === String(w?.hash).toLowerCase();
      await new Promise((s) => setTimeout(s, 1500));
    }
    return false;
  } catch { return false; }
}
export async function switchToRobinhood(p: Eip1193, env: Env) {
  try { await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x" + CHAIN_ID.toString(16) }] }); } catch (e) {
    if ((e as { code?: number })?.code !== 4902) throw e;
    await p.request({ method: "wallet_addEthereumChain", params: [{ chainId: "0x" + CHAIN_ID.toString(16), chainName: "Robinhood Chain", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: env.fork ? env.rhRpcs : [RH_PUBLIC_RPCS[0]], blockExplorerUrls: ["https://robinhoodchain.blockscout.com"] }] });
  }
}
/** eth_estimateGas on the page's node for the exact transaction, and the price to show. Throws the node's reason. */
export async function estimateEvm(c: PublicClient, tx: { from: Address; to: Address | null; data: Hex; value: bigint }) {
  const gas = await c.estimateGas({ account: tx.from, to: tx.to ?? undefined, data: tx.data, value: tx.value });
  const price = await c.getGasPrice();
  return { gas, price, limit: (gas * 130n) / 100n };
}
/** Explains a refusal, with the wallet's or node's own words in full. The route is created through the CREATE2 deployer
 *  (a plain call), so a creation-size refusal now means a wallet simulator limit on the CALL's inner creation. */
export function explainRefusal(e: unknown, initcodeBytes?: number): string {
  const x = e as { shortMessage?: string; details?: string; message?: string; data?: { message?: string } };
  const m = [x?.shortMessage, x?.details, x?.data?.message, (e as Error)?.message].filter((v, i, a) => v && a.indexOf(v) === i).join(" | ") || String(e);
  if (/reject|denied|cancel/i.test(m) && !/initcode|code size/i.test(m)) return "Cancelled in the wallet: nothing was sent.";
  if (/initcode|init code|max.?code.?size|code size|EIP-?3860|oversized/i.test(m) || (initcodeBytes && initcodeBytes > 49_152 && /invalid|exceed|too large/i.test(m)))
    return `Refused because of the creation's size (${initcodeBytes ?? "?"} bytes of initcode, over EIP-3860's standard 49,152): nothing was sent. The Robinhood node itself accepts it through the CREATE2 deployer (estimate about 12.4M gas). Full text: ${m}`;
  return m;
}
export async function sendEvm(p: Eip1193, tx: { from: Address; to: Address | null; data: Hex; value: bigint; gas: bigint }): Promise<Hex> {
  const params: Record<string, string> = { from: tx.from, data: tx.data, value: "0x" + tx.value.toString(16), gas: "0x" + tx.gas.toString(16) };
  if (tx.to) params.to = tx.to;
  return p.request({ method: "eth_sendTransaction", params: [params] });
}

// ───────────────────────── facts per step (what the machine gates on) ─────────────────────────
export interface Ctx {
  env: Env;
  inputs: { owner: string; guardian: string; pauser: string; relayOwner: string; keeper: string; feeRecipient: string; snOwner: string };
  record: { route: string | null; relay: string | null; routeNonce: number | null; relayNonce: number | null; blocks: Record<string, number>; salt: string | null; planDeployer?: string | null; sent: Record<string, { hash: string; status: string }> };
  plan: any | null;
  planCheck: { refuse?: string; deployed?: Set<string>; at?: string } | null;
  estimate: { gas: bigint; at: number } | { refused: string } | null;
  manualRelayBlock?: number | null;
  /** Steps already proven done and green on chain in this browser (machine.mjs rememberProven), for this route, plan and
   *  inputs only. Trusted as they are, so a reload doesn't re-read both chains from zero; the page re-verifies them in
   *  the background and drops one only on a definitive red (machine.mjs reconcileProven). */
  proven?: Record<string, Fact>;
  /** Called with the facts so far while the read runs (the same object gatherFacts returns, still filling in). */
  onProgress?: (d: Derived) => void;
}
export interface Derived { facts: Record<string, Fact>; f: { route: Address | null; guard: Address | null; relay: Address | null; routers: Record<string, Address>; plan: any | null; caps?: Record<string, bigint> }; webConfig: string | null; final: Line[] }

const ok = (cond: boolean, what: string): Line => ({ ok: cond, what });
const allGreen = (lines: Line[]) => lines.every((l) => l.ok !== false);

/** The route this owner deployed: the record's, else its CREATE2 address through the deterministic deployer (fixed by
 *  the owner's salt and the creation code with the inputs: no nonce to remember, a lost tab still finds it). */
export function routeCandidate(ctx: Ctx): Address | null {
  if (ctx.record.route) return getAddress(ctx.record.route);
  try { return ctx.env.artifacts && ctx.inputs.owner ? (routeAddress(ctx.inputs, ctx.env.artifacts) as Address) : null; } catch { return null; }
}
export function relayCandidate(ctx: Ctx): Address | null {
  if (ctx.record.relay) return getAddress(ctx.record.relay);
  if (ctx.record.relayNonce !== null && ctx.inputs.relayOwner) return getContractAddress({ from: getAddress(ctx.inputs.relayOwner), nonce: BigInt(ctx.record.relayNonce) });
  return null;
}

export async function gatherFacts(ctx: Ctx, c: PublicClient): Promise<Derived> {
  const A = ctx.env.artifacts, I = ctx.inputs;
  // every fact goes to the page as it lands (ctx.onProgress, at most every 250 ms): a slow check later in the walk never
  // hides what is already proven, and each proven step is remembered at once
  let pend: ReturnType<typeof setTimeout> | null = null;
  const push = () => { if (!ctx.onProgress || pend) return; pend = setTimeout(() => { pend = null; ctx.onProgress?.(out); }, 250); };
  // ?debug=1 on the page: every fact with its time and state in the console (the owner's tab can be read remotely)
  const t0 = Date.now(), dbg = typeof window !== "undefined" && /[?&]debug=1\b/.test(window.location.search);
  const facts: Record<string, Fact> = new Proxy({} as Record<string, Fact>, { set: (t, k, v) => {
    (t as any)[k] = v; push();
    if (dbg) console.info(`[stock-deploy] +${Date.now() - t0} ms ${String(k)} ${v?.done ? (v.green ? "done" : "RED") : v?.wait ? "pending" : "-"}${v?.reason ? `: ${v.reason}` : ""}`);
    return true;
  } });
  const out: Derived = { facts, f: { route: null, guard: null, relay: null, routers: {}, plan: ctx.plan }, webConfig: null, final: [] };
  /** A step proven done + green before (cached for this route, plan and inputs), or null. */
  const pv = (id: string): Fact | null => { const x = ctx.proven?.[id]; return x && x.done && x.green && !x.wait ? x : null; };
  const route = routeCandidate(ctx);
  // estimate: a fresh accepted estimate (10 min), or the route already exists
  const est = ctx.estimate;
  facts.estimate = est && "refused" in est ? { done: false, green: false, reason: est.refused } : { done: !!(est && Date.now() - est.at < 600_000), green: true };
  if (!route || !(await c.getCode({ address: route }).then((x) => !!x && x.length > 2).catch(() => false))) return out;
  // deploy: the route exists, its code is the audited build, and its constructor values are the inputs
  const r = rhReads(c, A, route);
  const T = async <X,>(f: () => Promise<X>): Promise<X | null> => { try { return await f(); } catch { return null; } };
  const eq = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
  // all at once: viem folds the calls into one multicall, the two code reads run beside it
  const [cRoute, dOwner, dGuardian, dPauser, dFeeR, dFeeBps, dMaxLs, cGuard] = await Promise.all([
    r.codeIs(route, "route").catch(() => false), T(r.owner), T(r.guardian), T(r.gPauser), T(r.feeRecipient), T(r.feeBps), T(r.maxLsDeposit),
    r.ism().then((g) => r.codeIs(g as Address, "guard")).catch(() => false),
  ]);
  const dl: Line[] = [
    ok(cRoute, `route runtime = audited build (${A.route.runtime.size} bytes, immutables masked keccak ${A.route.runtime.maskedKeccak.slice(0, 18)}…)`),
    ok(eq(dOwner, I.owner), "route owner = the owner input"),
    ok(eq(dGuardian, I.guardian), "route guardian = the guardian input"),
    ok(eq(dPauser, I.pauser), "guard pauser = the pauser input"),
    ok(eq(dFeeR, I.feeRecipient), "fee recipient (permanent) = the input"),
    ok(BigInt((dFeeBps as bigint | null) ?? -1) === BigInt(FEE_BPS_DEFAULT), "platform fee 50 bps"),
    ok(BigInt((dMaxLs as bigint | null) ?? -1) === MAX_LS_DEPOSIT_DEFAULT, "per-deposit cap $1,000 (MAX_LS_DEPOSIT default)"),
    ok(cGuard, "guard runtime = audited SStockGuardIsm"),
  ];
  facts.estimate = { done: true, green: true };
  facts.deploy = { done: true, green: allGreen(dl), lines: dl };
  out.f.route = route;
  out.f.guard = (await T(r.ism)) as Address | null;
  if (!allGreen(dl)) return out;

  // plan: built for THIS route, collision rule passed, the 17 routers equal the route's own routerAddress
  const sn = snReads(ctx.env);
  // a dropped wallet or another account: "connect the account", pending (never red); nothing after it is read
  const acct = planAccountFact(ctx.record?.planDeployer ?? null, I.snOwner);
  if (acct) { facts.plan = acct; return out; }
  const pPlan = pv("plan");
  if (pPlan && ctx.plan && getAddress(ctx.plan.route) === route) facts.plan = pPlan;
  else if (ctx.plan && ctx.planCheck && !ctx.planCheck.refuse) {
    const pl: Line[] = [ok(getAddress(ctx.plan.route) === route, "the plan was made for this route"), ok(BigInt(ctx.plan.deployer) === BigInt(I.snOwner), "the plan's deployer = the Starknet owner account")];
    const items = ctx.plan.items.filter((x: any) => x.ticker);
    const onChain = await Promise.all(items.map((it: any) => T(() => r.routerAddress(A.collateral.code as Hex, it.token))));
    items.forEach((it: any, k: number) => pl.push(ok(eq(onChain[k], it.router), `router ${it.ticker} = route.routerAddress (${it.router})`)));
    facts.plan = { done: true, green: allGreen(pl), lines: pl };
  } else if (ctx.planCheck?.refuse) facts.plan = { done: false, green: false, reason: ctx.planCheck.refuse };
  if (!facts.plan?.done || !facts.plan.green) return out;

  const P = ctx.plan;
  // One read per value per refresh (sn-verify runs over the same tokens up to 4 times), and every failed read counted:
  // a check that saw a failed read and is not green is pending and read again, never red (machine.mjs unreadFact).
  const memo = new Map<string, Promise<any>>();
  const once = <X,>(k: string, f: () => Promise<X>): Promise<X> => {
    let p = memo.get(k);
    if (!p) { p = f().catch((e) => { memo.delete(k); throw e; }); memo.set(k, p); }
    return p;
  };
  // each verify counts its OWN failed reads (verifies run side by side, and a memoized failure counts for every reader)
  const mkIo = (cnt: { n: number }) => {
    const n = <X,>(p: Promise<X>): Promise<X> => p.catch((e) => { cnt.n++; throw e; });
    const coll = (router: Address) => n(once(`coll:${router}`, () => r.coll(router)));
    return {
      classAt: (a: string) => n(once(`cls:${a}`, () => sn.classAtStrict(a))).then((x) => "0x" + x.toString(16)).catch(() => "0x0"),
      call: (to: string, fn: string, cd: (string | number | bigint)[] = []) => n(once(`call:${to}:${fn}:${cd.join(",")}`, () => sn.call(to, fn, cd))),
      rh: { routeIsm: () => n(once("ism", () => r.ism())), routeOf: (t: Address) => n(once(`routeOf:${t}`, () => r.routeOf(t))), backing: (t: Address) => n(once(`backing:${t}`, () => r.backing(t))),
        routerSn: async (router: Address) => (await coll(router)).snRouter, routerOwner: async (router: Address) => (await coll(router)).owner, routerIsm: async (router: Address) => (await coll(router)).ism },
    };
  };
  /** Runs one sn-verify; `unread` = reads that failed during it (a throw counts as one). */
  const verify = async (plan: any, opts: any) => {
    const lines: Line[] = []; const cnt = { n: 0 }; let g = false;
    try { g = await snVerify(plan, mkIo(cnt), (e: Line) => lines.push(e), opts); } catch (e) { cnt.n++; lines.push(ok(false, `read failed: ${(e as Error).message}`)); }
    return { g, lines, unread: cnt.n };
  };
  /** `f` over `xs`, at most `k` at a time (the Starknet relay serves 6 per visitor at once). */
  const pool = async <X, Y>(xs: X[], k: number, f: (x: X) => Promise<Y>): Promise<Y[]> => {
    const res: Y[] = new Array(xs.length); let i = 0;
    await Promise.all(Array.from({ length: Math.min(k, xs.length) }, async () => { while (i < xs.length) { const j = i++; res[j] = await f(xs[j]); } }));
    return res;
  };
  // the 19 multicalls, one at a time: done = the class is at the predicted address; green = sn-verify's lines for it
  const heads: Line[] = [];
  if (pv("sn-00") && pv("sn-01")) { facts["sn-00"] = pv("sn-00")!; facts["sn-01"] = pv("sn-01")!; }
  else {
    const cls = await Promise.all([sn.classAtStrict(P.snRhIsm).catch(() => null), sn.classAtStrict(P.zeroFeeHook).catch(() => null)]);
    const up = cls.map((x) => (x === null ? null : x !== 0n));
    let hu = 0;
    if (up[0] || up[1]) { const v = await verify({ ...P, items: [] }, { head: true }); heads.push(...v.lines); hu = v.unread; }
    // a head not deployed yet (or unreadable just now) is pending, never red: machine.mjs snHeadFact
    facts["sn-00"] = unreadFact(snHeadFact(up[0], heads, "SnRhIsm"), hu);
    facts["sn-01"] = unreadFact(snHeadFact(up[1], heads, "ZeroFeeHook"), hu);
  }
  // the 17 S- tokens side by side (4 at a time), each skipped when already proven
  await pool(Array.from({ length: 17 }, (_, j) => j + 2), 4, async (k) => {
    const id = `sn-${String(k).padStart(2, "0")}`;
    if (pv(id)) { facts[id] = pv(id)!; return; }
    const it = P.items[k];
    const cls = await sn.classAtStrict(it.address).catch(() => null);
    const v = cls !== null && cls !== 0n ? await verify(P, { head: false, tickers: new Set([it.ticker]) }) : { lines: [] as Line[], unread: 0 };
    const fct = unreadFact(snItemFact(cls, SYNTHETIC, v.lines), v.unread);
    if (fct) facts[id] = fct;
  });
  const all: Line[] = [];
  if (pv("sn-verify")) facts["sn-verify"] = pv("sn-verify")!;
  else if (Array.from({ length: 19 }, (_, k) => facts[`sn-${String(k).padStart(2, "0")}`]?.done).every(Boolean)) {
    const v = await verify(P, {});
    all.push(...v.lines);
    facts["sn-verify"] = unreadFact({ done: true, green: v.g, lines: all }, v.unread);
  }
  if (!facts["sn-verify"]?.green) return out;

  // the two Day 1 routes, each in two halves
  for (const t of ["USDG", "SPY"] as const) {
    const it = P.items.find((x: any) => x.ticker === t);
    const router = (await T(() => r.routeOf(t === "USDG" ? USDG : SPY))) as Address | null;
    if (!router || BigInt(router) === 0n) break;
    out.f.routers[t] = router;
    facts[`route-${t}`] = { done: true, green: eq(router, it.router), lines: [ok(eq(router, it.router), `router ${router} = the plan's ${it.router}`)] };
    const share = await T(() => r.gSaleShareBps(router));
    if (Number(share) !== SALE_SHARE_BPS_DEFAULT) break;
    facts[`share-${t}`] = { done: true, green: true, lines: [ok(true, `sale reserve share ${t} 8000`)] };
  }
  if (!facts["share-SPY"]?.done) return out;
  // only USDG and SPY have routes on day 1; the others print "(no Robinhood route yet ...)" notes, never a FAIL
  if (pv("routes-verify")) facts["routes-verify"] = pv("routes-verify")!;
  else { const rv = await verify(P, { head: true }); facts["routes-verify"] = unreadFact({ done: true, green: rv.g, lines: rv.lines }, rv.unread); }
  if (!facts["routes-verify"].green || facts["routes-verify"].wait) return out;

  // wire, fund
  const [kOn, v1raw, bal] = await Promise.all([T(() => r.keeper(I.keeper as Address)), T(() => r.venue(1)), c.getBalance({ address: I.keeper as Address }).catch(() => 0n)]);
  const v1 = v1raw as any;
  if (kOn === true) facts["wire-keeper"] = { done: true, green: true, lines: [ok(true, `keeper(${I.keeper}) = true`)] };
  if (v1 && BigInt(v1.router) !== 0n) {
    const good = eq(v1.router, KYBER) && eq(v1.approveTarget, KYBER) && Number(v1.kind) === 1 && v1.enabled === true;
    facts["wire-kyber"] = { done: true, green: good, lines: [ok(good, "venue 1 = Kyber (checked calldata), enabled")] };
  }
  // once proven, a funded keeper stays done: it spends its float on gas, so its balance drops below 0.01 ETH by design
  if (pv("fund-keeper")) facts["fund-keeper"] = pv("fund-keeper")!;
  else if (bal >= KEEPER_FLOAT_WEI || ctx.record.sent["fund-keeper"]?.status === "ok") facts["fund-keeper"] = { done: true, green: true, lines: [ok(true, `keeper balance ${Number(bal) / 1e18} ETH`)] };

  // relay
  const relay = relayCandidate(ctx);
  if (relay && (await r.hasCode(relay).catch(() => false))) {
    const [cRelay, rRoute, rOwner, rPend, rOp, rKeep] = await Promise.all([r.codeIs(relay, "relay").catch(() => false), T(() => r.relayRoute(relay)), T(() => r.relayOwner(relay)),
      T(() => r.relayPendingOwner(relay)), T(() => r.relayOperator(relay, I.keeper as Address)), T(() => r.keeper(relay))]);
    const rl: Line[] = [
      ok(cRelay, "relay runtime = audited RhKeeperRelay"),
      ok(eq(rRoute, route), "relay ROUTE() = this route"),
      ok(eq(rOwner, I.relayOwner), "relay owner = the relay-owner input (its own cold key)"),
      ok(BigInt(((rPend as string | null) ?? "0x1")) === 0n, "relay: no pending owner"),
    ];
    out.f.relay = relay;
    facts["relay-deploy"] = { done: true, green: allGreen(rl), lines: rl };
    if (rOp === true) facts["relay-operator"] = { done: true, green: true, lines: [ok(true, `operator(${I.keeper}) = true`)] };
    if (rKeep === true) facts["relay-keeper"] = { done: true, green: true, lines: [ok(true, `route keeper(relay) = true`)] };
  } else if (I.relayOwner && !ctx.record.sent["relay-deploy"]) {
    // not deployed yet: the relay owner pays for it, so it must hold ETH first (pending, never red)
    const rb = await c.getBalance({ address: I.relayOwner as Address }).catch(() => null);
    const ff = relayFundFact(I.relayOwner, rb);
    if (ff) facts["relay-deploy"] = ff;
  }
  if (!facts["relay-keeper"]?.done) return out;

  // final: forge `check` (port), routeb-go `check` (shared checkRelay), web-config (shared buildConfig + the site's parser)
  const fin: Line[] = [];
  // wave 2 routes already on chain (signed after this check): noted here, verified at wave2-verify
  const tokenOf = (t: string) => P.items.find((x: any) => x.ticker === t)?.token as Address;
  const w2: Record<string, Address | null> = {};
  const w2r = await Promise.all(WAVE2.map((t) => T(() => r.routeOf(tokenOf(t)))));
  WAVE2.forEach((t, k) => { w2[t] = w2r[k] as Address | null; });
  const w2n = Object.values(w2).filter((a) => a && BigInt(a) !== 0n).length;
  const pFinal = pv("final-check");
  if (pFinal) { facts["final-check"] = pFinal; out.final = pFinal.lines ?? []; out.webConfig = pFinal.webConfig ?? null; }
  else {
    const finUnread = { n: 0 };
    const g1 = await routeCheck(route, r, { keepers: [I.keeper, relay], relayOperators: [I.keeper], expect: "USDG,SPY", extraOk: WAVE2, plan: P, raiseTargets: { USDG: USDG_RAISE }, unread: finUnread }, (e: Line) => fin.push(e));
    const relayBlock = ctx.record.blocks["relay-deploy"] ?? ctx.manualRelayBlock ?? null;
    const relayReads = {
      code: (a: Address) => r.hasCode(a), relayRoute: () => r.relayRoute(relay!), isKeeper: (a: Address) => r.keeper(a), isOperator: (a: Address) => r.relayOperator(relay!, a),
      operatorLog: async () => {
        if (relayBlock === null) throw new Error("the relay's deploy block is unknown: enter it (the relay transaction's block number)");
        const logs = await c.getLogs({ address: relay!, event: parseAbiItem("event OperatorSet(address indexed operator, bool on)"), fromBlock: BigInt(relayBlock), toBlock: "latest" });
        return logs.sort((a, b) => (a.blockNumber === b.blockNumber ? (a.logIndex ?? 0) - (b.logIndex ?? 0) : Number((a.blockNumber ?? 0n) - (b.blockNumber ?? 0n)))).map((l) => ({ op: l.args.operator!, on: l.args.on! }));
      },
      owner: r.owner, guardian: r.guardian, pauser: r.gPauser, relayOwner: () => r.relayOwner(relay!), relayPendingOwner: () => r.relayPendingOwner(relay!), keepers: r.keepers,
    };
    let g2 = false;
    try { await checkRelay(route, relay, I.keeper, relayReads); g2 = true; fin.push(ok(true, "routeb-go check: relay is this route's keeper, only operator the keeper, owner its own cold key, no pending owner")); }
    catch (e) { if (TRANSIENT.test(String((e as Error).message))) finUnread.n++; fin.push(ok(false, `routeb-go check: ${(e as Error).message}`)); }
    let g3 = false;
    try {
      const snCls = async (a: string) => (await sn.classAtStrict(a));
      const { config, skipped } = await buildConfig(P, {
        buyImpl: r.buyImpl, sellImpl: r.sellImpl, homeImpl: r.homeImpl, ism: r.ism, feeBps: r.feeBps, routeOf: r.routeOf,
        sExists: async (a: string) => { const k = await snCls(a); return a === P.zeroFeeHook ? k !== 0n : k === SYNTHETIC; },
        snRouter: async (a: string) => { const x = await sn.call(a, "routers", [4663]); return BigInt(x[0]) + (BigInt(x[1]) << 128n); },
        relay: async () => checkRelay(route, relay, I.keeper, relayReads),
      }, await import("@/lib/starknet/stockRouteB.json").then((m) => m.default ?? m));
      const { parseRouteBConfig } = await import("@/lib/starknet/stockRouteB");
      const pr = parseRouteBConfig(config);
      const nStocks = "config" in pr ? Object.keys(pr.config.stocks).length : 0;
      g3 = "config" in pr && nStocks === 1 + w2n && config.keeperRelayOperator === getAddress(I.keeper);
      fin.push(ok(g3, `web-config: ${"config" in pr ? `parser: OK, ${nStocks} stock(s)` : `parser: MISSING ${pr.missing.join(", ")}`}; keeperRelayOperator = keeper${skipped.length ? `; not on chain yet, left out: ${skipped.join(", ")}` : ""}`));
      out.webConfig = JSON.stringify(config, null, 2) + "\n";
    } catch (e) { if (TRANSIENT.test(String((e as Error).message))) finUnread.n++; fin.push(ok(false, `web-config: ${(e as Error).message}`)); }
    out.final = fin;
    // a read that failed (429, timeout, "unknown RPC error") makes it pending and re-read, never red (unreadFact)
    facts["final-check"] = unreadFact({ done: true, green: g1 && g2 && g3, lines: fin, ...(out.webConfig ? { webConfig: out.webConfig } : {}) }, finUnread.n)!;
  }
  if (!facts["final-check"].green || facts["final-check"].wait) return out;

  // wave 2: the other 15 stocks, in order (each route, then its sale share)
  let w2done = true;
  const w2share = await Promise.all(WAVE2.map((t) => (w2[t] && BigInt(w2[t]!) !== 0n ? T(() => r.gSaleShareBps(w2[t]!)) : Promise.resolve(null))));
  for (const [k, t] of WAVE2.entries()) {
    const it = P.items.find((x: any) => x.ticker === t);
    const router = w2[t];
    if (!router || BigInt(router) === 0n) { w2done = false; break; }
    out.f.routers[t] = router;
    facts[`route-${t}`] = { done: true, green: eq(router, it.router), lines: [ok(eq(router, it.router), `router ${router} = the plan's ${it.router}`)] };
    const share = w2share[k];
    if (Number(share) !== SALE_SHARE_BPS_DEFAULT) { w2done = false; break; }
    facts[`share-${t}`] = { done: true, green: true, lines: [ok(true, `sale reserve share ${t} 8000`)] };
  }
  if (w2done && pv("wave2-verify")) facts["wave2-verify"] = pv("wave2-verify")!;
  else if (w2done) {
    // u78: in parts, each remembered on its own (w2v-routes, w2v-head, w2v-<T>), the 18 Starknet parts 6 at a time (the
    // proxy's per-visitor lane): over this site's Starknet door (~0.8 s a call) the one-piece check (~229 calls in a row)
    // ran past the watchdog and never finished, so it was never remembered either
    const tickers: string[] = P.items.filter((x: any) => x.ticker).map((x: any) => x.ticker);
    const total = tickers.length;
    let verified = 0;
    const progress = () => { facts["wave2-verify"] = { done: false, green: true, wait: true, reason: `${verified}/${total} routes verified on both chains (Robinhood routes ${facts["w2v-routes"]?.done ? "checked" : "being checked"}): reading on` }; };
    progress();
    const routesPart = async () => {
      if (pv("w2v-routes")) { facts["w2v-routes"] = pv("w2v-routes")!; return; }
      const wl: Line[] = []; const w2Unread = { n: 0 };
      const ga = await routeCheck(route, r, { keepers: [I.keeper, relay], relayOperators: [I.keeper], plan: P, raiseTargets: { USDG: USDG_RAISE }, unread: w2Unread }, (e: Line) => wl.push(e));
      facts["w2v-routes"] = unreadFact({ done: true, green: ga, lines: wl }, w2Unread.n)!;
      progress();
    };
    const snPart = async (j: string) => {
      const id = `w2v-${j}`;
      if (pv(id)) facts[id] = pv(id)!;
      else {
        const v = j === "head" ? await verify({ ...P, items: [] }, { head: true }) : await verify(P, { head: false, tickers: new Set([j]) });
        facts[id] = unreadFact({ done: true, green: v.g, lines: v.lines }, v.unread)!;
      }
      if (j !== "head" && facts[id].done && facts[id].green) { verified++; progress(); }
    };
    await Promise.all([routesPart(), pool(["head", ...tickers], 6, snPart)]);
    const parts = ["w2v-routes", "w2v-head", ...tickers.map((t) => `w2v-${t}`)].map((id) => facts[id]);
    const wl: Line[] = parts.flatMap((p) => p?.lines ?? []);
    if (parts.some((p) => !p || p.wait)) facts["wave2-verify"] = { done: false, green: true, wait: true, retry: true, lines: wl, reason: `${verified}/${total} routes verified on both chains; the rest could not be read just now (reading again)` };
    else facts["wave2-verify"] = { done: true, green: parts.every((p) => p.done && p.green), lines: wl };
  }

  // wave 3 (owner 2026-12-15: silver, gold, Anthropic), once the 17 are verified: each S- token, then its route in two
  // halves, then one check over the new routes on both chains and the web config with them in it
  const W: any[] = P.w3 ?? [];
  if (W.length === WAVE3.length && facts["wave2-verify"]?.done && facts["wave2-verify"].green && !facts["wave2-verify"].wait) {
    const P3 = { ...P, items: W };
    await pool(W, 3, async (it: any) => {
      const id = `w3sn-${it.ticker}`;
      if (pv(id)) { facts[id] = pv(id)!; return; }
      const cls = await sn.classAtStrict(it.address).catch(() => null);
      // read and not there: an explicit "not done" (so the one-signature batch offers it); unread: pending, never red
      if (cls === 0n) { facts[id] = { done: false, green: true }; return; }
      const v = cls !== null ? await verify(P3, { head: false, tickers: new Set([it.ticker]) }) : { lines: [] as Line[], unread: 0 };
      const fct = unreadFact(snItemFact(cls, SYNTHETIC, v.lines), v.unread);
      if (fct) facts[id] = fct;
    });
    if (W.every((it) => facts[`w3sn-${it.ticker}`]?.done && facts[`w3sn-${it.ticker}`].green)) {
      const w3r = await Promise.all(W.map((it) => T(() => r.routeOf(it.token as Address))));
      const w3share = await Promise.all(W.map((_, k) => (w3r[k] && BigInt(w3r[k] as string) !== 0n ? T(() => r.gSaleShareBps(w3r[k] as Address)) : Promise.resolve(null))));
      let w3done = true;
      for (const [k, it] of W.entries()) {
        const t = it.ticker as string, router = w3r[k] as Address | null;
        if (!router || BigInt(router) === 0n) { w3done = false; break; }
        out.f.routers[t] = router;
        facts[`route-${t}`] = { done: true, green: eq(router, it.router), lines: [ok(eq(router, it.router), `router ${router} = the plan's ${it.router}`)] };
        if (Number(w3share[k]) !== SALE_SHARE_BPS_DEFAULT) { w3done = false; break; }
        facts[`share-${t}`] = { done: true, green: true, lines: [ok(true, `sale reserve share ${t} 8000`)] };
      }
      const p3 = pv("wave3-verify");
      if (w3done && p3) { facts["wave3-verify"] = p3; out.webConfig = p3.webConfig ?? out.webConfig; }
      else if (w3done) {
        const wl: Line[] = []; const un = { n: 0 };
        const ga = await routeCheck(route, r, { keepers: [I.keeper, relay], relayOperators: [I.keeper], plan: P, wave3: true, unread: un }, (e: Line) => wl.push(e));
        const v = await verify(P3, { head: false });
        wl.push(...v.lines);
        let gc = false, cfg: string | null = null;
        try {
          const { config } = await buildConfig({ ...P, items: [...P.items, ...W] }, {
            buyImpl: r.buyImpl, sellImpl: r.sellImpl, homeImpl: r.homeImpl, ism: r.ism, feeBps: r.feeBps, routeOf: r.routeOf,
            sExists: async (a: string) => { const k = await sn.classAtStrict(a); return a === P.zeroFeeHook ? k !== 0n : k === SYNTHETIC; },
            snRouter: async (a: string) => { const x = await sn.call(a, "routers", [4663]); return BigInt(x[0]) + (BigInt(x[1]) << 128n); },
          }, await import("@/lib/starknet/stockRouteB.json").then((m) => m.default ?? m));
          // the relay pair was proven at final-check (a step before this one): the same two addresses
          config.keeperRelay = relay ? getAddress(relay) : null; config.keeperRelayOperator = relay ? getAddress(I.keeper) : null;
          const { parseRouteBConfig } = await import("@/lib/starknet/stockRouteB");
          const pr = parseRouteBConfig(config);
          const nStocks = "config" in pr ? Object.keys(pr.config.stocks).length : 0;
          const want = V1.length - 1 + W.length;
          gc = "config" in pr && nStocks === want && W.every((it) => !!config.stocks[it.ticker]);
          wl.push(ok(gc, `web-config: ${"config" in pr ? `parser: OK, ${nStocks} stock(s) (expected ${want})` : `parser: MISSING ${pr.missing.join(", ")}`}`));
          cfg = JSON.stringify(config, null, 2) + "\n";
        } catch (e) { if (TRANSIENT.test(String((e as Error).message))) un.n++; wl.push(ok(false, `web-config: ${(e as Error).message}`)); }
        if (cfg) out.webConfig = cfg;
        facts["wave3-verify"] = unreadFact({ done: true, green: ga && v.g && gc, lines: wl, ...(cfg ? { webConfig: cfg } : {}) }, un.n + v.unread)!;
      }
    }
  }


  // raise each Day 1 route to $250,000/h (queueLoosen, then applyLoosen after LOOSEN_DELAY)
  const nowS = (await c.getBlock().catch(() => null))?.timestamp ?? BigInt(Math.floor(Date.now() / 1000));
  for (const t of ["USDG", "SPY"] as const) {
    const router = out.f.routers[t];
    if (!router) break;
    const cap = await T(() => r.gCapacityOf(router));
    const pend = await T(() => r.gPending(router));
    if (cap === null || pend === null) break; // unread: nothing claimed, the next read tries again
    const rf = raiseFacts(t, cap as bigint, pend as readonly bigint[], nowS, t === "USDG" ? USDG_CAPACITY : STOCK_CAP_CEILING);
    if (rf.raise) facts[`raise-${t}`] = rf.raise;
    if (rf.apply) facts[`apply-${t}`] = rf.apply;
  }
  return out;
}

/** Builds the plan's collision verdict in the browser (sn-deploy-plan.mjs's on-chain rule; the file rule is replaced
 *  by the local record: a plan for another route with the same deployer and salt is refused there). */
export async function checkPlanOnChain(env: Env, plan: any) {
  const sn = snReads(env);
  return collisionCheck(plan, {
    classAt: sn.classAtStrict,
    enrolled: async (a: string) => { const j = await sn.call(a, "routers", [felt(RH.domain)]).catch(() => null); return j ? BigInt(j[0]) + (BigInt(j[1]) << 128n) : -1n; },
  });
}
export const V1_TICKERS = V1.map((x: any[]) => x[0] as string);

/** Is Arachnid's deterministic CREATE2 deployer (the route's creation path) deployed on the page's node? */
export async function create2DeployerReady(c: PublicClient): Promise<boolean> {
  const code = await c.getCode({ address: CREATE2_DEPLOYER as Address }).catch(() => undefined);
  return !!code && code.length > 2;
}

// ───────── Starknet batch sizing (the "sign all remaining Starknet steps" button) ─────────
/** Kept well under Starknet's per-transaction L2 gas bound. Measured 2026-12-13 on mainnet: all 19 items in one
 *  multicall = 172,632,960 L2 gas (about 4.04 STRK); one item = 4,321,360. */
export const MAX_SN_BATCH_L2_GAS = 600_000_000n;
type SnWalletCall = { contract_address: string; entry_point: string; calldata: string[] };
const hexFelt = (x: string | number | bigint) => "0x" + BigInt(x).toString(16);
/** The node's own estimate of a multicall from `account` (an unsigned simulation, nothing is sent). */
export async function estimateSnCalls(env: Env, account: string, calls: SnWalletCall[]): Promise<{ ok: true; l2Gas: bigint; fee: bigint } | { ok: false; error: string }> {
  const rpc = snRpc(env);
  try {
    const nonce = await rpc("starknet_getNonce", { block_id: "latest", contract_address: account });
    const calldata = snTx.getExecuteCalldata(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })), "1").map((x) => hexFelt(x as string));
    const z = { max_amount: "0x0", max_price_per_unit: "0x0" };
    const request = { type: "INVOKE", version: "0x3", sender_address: account, calldata, signature: [], nonce, resource_bounds: { l1_gas: z, l2_gas: z, l1_data_gas: z }, tip: "0x0", paymaster_data: [], account_deployment_data: [], nonce_data_availability_mode: "L1", fee_data_availability_mode: "L1" };
    const [e] = await rpc("starknet_estimateFee", { request: [request], simulation_flags: ["SKIP_VALIDATE"], block_id: "latest" });
    return { ok: true, l2Gas: BigInt(e.l2_gas_consumed ?? 0), fee: BigInt(e.overall_fee) };
  } catch (e) {
    const r = (e as { rpc?: unknown }).rpc;
    return { ok: false, error: r ? JSON.stringify(r).slice(0, 600) : (e as Error).message };
  }
}
/** A failure that more, smaller transactions could fix (size/resources), not one every split would repeat. */
const tooBig = (err: string) => /resource|steps|gas|too (large|big)|size|exceed|limit|out of/i.test(err);
/** The fewest even chunks of `ids` (plan order) whose multicalls each estimate fine under MAX_SN_BATCH_L2_GAS.
 *  `callsOf(ids)` builds a chunk's calls. Throws the node's own text when a failure isn't about size. */
export async function planSnChunks(env: Env, account: string, ids: string[], callsOf: (ids: string[]) => SnWalletCall[]) {
  for (let k = 1; k <= ids.length; k++) {
    const chunks = chunkIds(ids, k) as string[][];
    const ests = [];
    let fits = true;
    for (const c of chunks) {
      const e = await estimateSnCalls(env, account, callsOf(c));
      if (!e.ok) { if (c.length === 1 || !tooBig(e.error)) throw new Error(`the node refused ${c.join(", ")}: ${e.error}`); fits = false; break; }
      if (e.l2Gas > MAX_SN_BATCH_L2_GAS) { if (c.length === 1) throw new Error(`${c[0]} alone needs ${e.l2Gas} L2 gas`); fits = false; break; }
      ests.push(e);
    }
    if (fits) return { chunks, fees: ests.map((e) => e.fee), l2Gas: ests.map((e) => e.l2Gas) };
  }
  throw new Error("no Starknet step to batch");
}
