// Uni stock v2 migration, phase 1, as data (owner approved 2026-11-02: "fix things that are flagging on chain"). What to
// send, on which chain, in what order, and how to tell from the chain alone that each step is done. Driven by the /owner
// card components/owner/OwnerMirrorsV2.tsx from the owner's own wallet; nothing here signs or holds a key.
//
//   Robinhood Chain MirrorVaultEvm (v6) -> Base MirrorRelay (v6) -> Arc MirrorHubEvmV2 (hub v6) -> MirrorTokenV2 x 27
//
// v2 tokens are plain ERC20 + permit (no transfer hook, freeze or privileged burn: contracts/src/mirror/v2). The lane
// contracts (vault, relay, buy/sell routers, courier) are the UNCHANGED v5 sources (bytecode from mirrorArtifacts.json),
// redeployed because each is wired once to its hub. Both signer quorums, the oracle, desk and keeper are reused.
// Every new contract is created through the standard CREATE2 deployer, so its address is fixed before it exists. The
// v2 tokens are read back from the hub (`mirrorOf(underlying)`), never predicted.
//
// Order (the owner's): (a) pause v1 vault deposits, (b) deploy v2, (c) list + wire the 27 stocks (Arc in transactions of
// 9: Arc refuses a transaction over 2^24 gas), (d) cut v1 minting, (e) move the owner's v1 balances to v2 1:1.
// (f) phase 2s one owner step: the oracle prices the v2 tokens (feeds + first prices copied from the live v1 prices).
// The site, cosigner config and keeper then switch by mirrors-mainnet.json; the pair launcher via "Allow N more stocks as pairs".
import { concatHex, encodeDeployData, encodeFunctionData, erc20Abi, getContractAddress, keccak256, toHex,
  type Abi, type Address, type EncodeDeployDataParameters, type EncodeFunctionDataParameters, type Hex, type PublicClient, type ReadContractParameters } from "viem";
import v1Arts from "@/lib/generated/mirrorArtifacts.json";
import v2Arts from "@/lib/generated/mirrorV2Artifacts.json";
import live from "@/lib/generated/mirrors-mainnet.json";
import { CHAIN, CREATE2_DEPLOYER, GUARDIAN, HUB_FAST_FEE_BPS, LIMITS, OWNER, ROUTE, type Batches, type Call, type Step, type StepCtx } from "@/lib/mirrorsDeploy";

export { OWNER, CHAIN };

type Art = { abi: readonly unknown[]; bytecode?: Hex };
type Name = "MirrorDesk" | "MirrorOracle" | "MirrorHubEvm" | "MirrorRelay" | "MirrorVaultEvm" | "MirrorBuyRouter" | "MirrorSellRouter" | "MirrorCourier" | "MirrorHubEvmV2" | "MirrorTokenV2Deployer" | "MirrorTokenV2";
const ART = { ...(v1Arts as unknown as Record<string, Art>), ...(v2Arts as unknown as Record<string, Art>) } as Record<Name, Art>;
const enc = (n: Name, functionName: string, args: unknown[]): Hex =>
  encodeFunctionData({ abi: ART[n].abi as Abi, functionName, args } as unknown as EncodeFunctionDataParameters);
const rd = (c: PublicClient, address: Address, n: Name, functionName: string, args: unknown[] = []): Promise<unknown> =>
  c.readContract({ address, abi: ART[n].abi as Abi, functionName, args } as unknown as ReadContractParameters);

/** The v1 (hub v5) lane, from the app file: its `legacy` block once the site has switched to v2, else the live one. */
const v1Lane = ((live as unknown as { legacy?: { hubs: { robinhood: string }; reserves: { robinhood: { vault: string } }; relays: { robinhood: string } } }).legacy ?? (live as unknown as { hubs: { robinhood: string }; reserves: { robinhood: { vault: string } }; relays: { robinhood: string } }));
export const V1 = {
  hub: v1Lane.hubs.robinhood as Address,
  vault: v1Lane.reserves.robinhood.vault as Address,
  relay: v1Lane.relays.robinhood as Address,
  quorumArc: live.quorum.arc as Address,
  quorumRh: live.quorum.robinhood as Address,
};
const ORACLE = live.oracle as Address;
/** Retired lanes' leftovers (lib/generated/mirrors-mainnet.v4.json and .v5.json): Base relays and Robinhood buy routers. */
const RETIRED_RELAYS: Address[] = ["0x51cB6E5A3b1E2c40138A3E04a6Ea707a6295Ed1a", "0xcb365c397DdC13062866dCCCfFdaaa48bd6519f6"];
const RETIRED_BUY_ROUTERS: Address[] = ["0xd70f517cEd7DCaC7d691B137F9Ef0CD6759A0dC0", "0x4248F37e56d40935Abead2a2DE2F9be9fceE49d5"];
const ORACLE_HEARTBEAT_S = 3_600; // the v1 feeds' heartbeat (lib/mirrorsDeploy.ts ORACLE_HEARTBEAT)
/** Arc caps a transaction at 2^24 gas; a v2 listing is ~1.16M gas, so 9 per transaction (~10.4M). */
export const ARC_LIST_CHUNK = 9;
const CALL_CHUNK = 10; // a smart-account wallet batch takes at most 10 calls
const RH_LIST_CHUNK = 25;
const RELAY_FLOAT_WEI = 4n * 10n ** 15n; // same forward float as the v5 relay
const SALT_TAG = "unipad.mirrors.v2";
const ZERO32 = "0x" + "0".repeat(64);
const ZERO: Address = "0x0000000000000000000000000000000000000000";
const eq = (a: unknown, b: string) => String(a).toLowerCase() === b.toLowerCase();

interface Deployable { key: string; chainId: number; art: Name; address: Address; salt: Hex; initcode: Hex }
function deployable(key: string, chainId: number, art: Name, args: unknown[]): Deployable {
  const initcode = encodeDeployData({ abi: ART[art].abi as Abi, bytecode: ART[art].bytecode!, args } as unknown as EncodeDeployDataParameters);
  const salt = keccak256(toHex(`${SALT_TAG}:${key}`));
  return { key, chainId, art, salt, initcode, address: getContractAddress({ from: CREATE2_DEPLOYER, salt, bytecode: initcode, opcode: "CREATE2" }) };
}

export interface V2Plan {
  tokenDeployer: Deployable; hub: Deployable; courier: Deployable; relay: Deployable; vault: Deployable; sellRouter: Deployable; buyRouter: Deployable;
}
export function mirrorsV2Plan(): V2Plan {
  const tokenDeployer = deployable("token-deployer.v6", CHAIN.arc.id, "MirrorTokenV2Deployer", []);
  const hub = deployable("hub.v6.robinhood", CHAIN.arc.id, "MirrorHubEvmV2", [CHAIN.arc.router, CHAIN.base.selector, OWNER, GUARDIAN, V1.hub, tokenDeployer.address]);
  const courier = deployable("courier.v6", CHAIN.arc.id, "MirrorCourier", [hub.address, V1.quorumArc, OWNER]);
  const relay = deployable("relay.v6.robinhood", CHAIN.base.id, "MirrorRelay", [CHAIN.base.router, CHAIN.robinhood.selector, CHAIN.arc.selector, OWNER]);
  const vault = deployable("vault.v6.robinhood", CHAIN.robinhood.id, "MirrorVaultEvm", [CHAIN.robinhood.router, CHAIN.base.selector, OWNER]);
  const sellRouter = deployable("sell-router.v6", CHAIN.robinhood.id, "MirrorSellRouter",
    [ROUTE.usdg, ROUTE.kyber, vault.address, ROUTE.relayDepository, V1.quorumRh, OWNER, GUARDIAN, BigInt(Math.round(LIMITS.sellPayoutPerHourUsd * 1e6))]);
  const buyRouter = deployable("buy-router.v6", CHAIN.robinhood.id, "MirrorBuyRouter", [ROUTE.usdg, ROUTE.kyber, vault.address, courier.address, OWNER]);
  return { tokenDeployer, hub, courier, relay, vault, sellRouter, buyRouter };
}

// ---------------------------------------------------------------- reads
/** Code at `a`? A failed read throws (never "no"): a step decided on it would resend what exists. */
async function has(c: PublicClient, a: Address): Promise<boolean> {
  let last: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      const code = await c.getCode({ address: a });
      return !!code && code !== "0x";
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 700 * (i + 1)));
    }
  }
  throw new Error(`couldn't read ${a} from the chain: try again in a moment. ${(last as Error)?.message?.slice(0, 120) ?? ""}`);
}
const chunks = <T,>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
const create2Call = (d: Deployable): Call => ({ to: CREATE2_DEPLOYER, data: concatHex([d.salt, d.initcode]) });
type Bucket = readonly [bigint, bigint, bigint, bigint, boolean, bigint, bigint, bigint]; // RateLimit.Bucket getter

/** One v1 stock as hub v5 lists it on chain (immutable facts; read once per page). */
export interface V1Stock { v1: Address; name: string; symbol: string; decimals: number; underlying: Address }
let v1Cache: Promise<V1Stock[]> | null = null;
export function v1Stocks(c: PublicClient): Promise<V1Stock[]> {
  if (!v1Cache) {
    v1Cache = (async () => {
      const n = Number(await rd(c, V1.hub, "MirrorHubEvm", "mirrorCount"));
      const tok = ART.MirrorTokenV2.abi as Abi;
      return Promise.all(Array.from({ length: n }, async (_, i) => {
        const v1 = (await rd(c, V1.hub, "MirrorHubEvm", "mirrors", [BigInt(i)])) as Address;
        const r = (fn: string) => c.readContract({ address: v1, abi: tok, functionName: fn } as unknown as ReadContractParameters);
        const [name, symbol, decimals, under] = await Promise.all([r("name"), r("symbol"), r("decimals"), r("underlying")]);
        return { v1, name: String(name), symbol: String(symbol), decimals: Number(decimals), underlying: `0x${String(under).slice(-40)}` as Address };
      }));
    })();
    v1Cache.catch(() => { v1Cache = null; });
  }
  return v1Cache;
}
/** v2 token of each v1 stock (zero = not listed on hub v6 yet). */
async function v2Of(c: PublicClient, hub: Address, ss: V1Stock[]): Promise<Address[]> {
  if (!(await has(c, hub))) return ss.map(() => ZERO);
  return Promise.all(ss.map(async (s) => (await rd(c, hub, "MirrorHubEvmV2", "mirrorOf", [`0x${s.underlying.slice(2).padStart(64, "0")}`])) as Address));
}
/** v1 deposits not yet minted on Arc (scans the last 400 vault deposit ids; older ones landed long ago). */
export async function v1InFlight(ctx: StepCtx): Promise<{ deposits: number; pending: number[] }> {
  const n = Number(await rd(ctx.read(CHAIN.robinhood.id), V1.vault, "MirrorVaultEvm", "deposits"));
  const arc = ctx.read(CHAIN.arc.id);
  const ids = Array.from({ length: Math.min(n, 400) }, (_, i) => n - 1 - i);
  const landed = await Promise.all(ids.map((id) => rd(arc, V1.hub, "MirrorHubEvm", "landed", [BigInt(id)]).then(Boolean)));
  return { deposits: n, pending: ids.filter((_, i) => !landed[i]).reverse() };
}

// ---------------------------------------------------------------- steps
/** A /owner step plus its plain one-line description and gas estimate (fork-measured on Arc; estimated elsewhere). */
export interface V2Step extends Step { desc: string; gas: string }

function deployStep(id: string, title: string, desc: string, gas: string, ds: Deployable[], group: number[][]): V2Step {
  return {
    id, chainId: ds[0].chainId, title, desc, gas,
    status: async ({ read }) => {
      const on = await Promise.all(ds.map((d) => has(read(d.chainId), d.address)));
      return { done: on.every(Boolean), note: `${on.filter(Boolean).length}/${ds.length} deployed` };
    },
    build: async ({ read }) => {
      const on = await Promise.all(ds.map((d) => has(read(d.chainId), d.address)));
      return group.map((g) => g.filter((i) => !on[i]).map((i) => create2Call(ds[i]))).filter((b) => b.length);
    },
  };
}

export function mirrorsV2Steps(P: V2Plan = mirrorsV2Plan()): V2Step[] {
  const steps: V2Step[] = [];
  const hub = P.hub.address;

  // (a) stop new v1 mints at the source; whatever is already in flight lands before (d)
  steps.push({
    id: "v2-rh-pause-v1", chainId: CHAIN.robinhood.id, gas: "~30k gas on Robinhood",
    title: "Robinhood: pause deposits into the v1 vault",
    desc: "Stops new v1 Uni stock mints (and v1 instant buys); releases and sells keep working.",
    status: async (ctx) => {
      const paused = Boolean(await rd(ctx.read(CHAIN.robinhood.id), V1.vault, "MirrorVaultEvm", "depositsPaused"));
      const f = await v1InFlight(ctx).catch(() => null);
      const fl = f ? `${f.pending.length} v1 deposit${f.pending.length === 1 ? "" : "s"} in flight` : "in-flight unreadable";
      return { done: paused, note: `${paused ? "paused" : "open"} · ${fl}` };
    },
    build: async ({ read }) =>
      (await rd(read(CHAIN.robinhood.id), V1.vault, "MirrorVaultEvm", "depositsPaused")) ? [] : [[{ to: V1.vault, data: enc("MirrorVaultEvm", "setDepositsPaused", [true]) }]],
  });

  // (b) deploy v2
  steps.push(deployStep("v2-arc-deploy", "Arc: deploy hub v6, its token deployer and courier",
    "Three new contracts on Arc; nothing is listed or wired yet.", "~6.5M gas (~0.13 USDC)",
    [P.tokenDeployer, P.hub, P.courier], [[0], [1], [2]]));
  steps.push(deployStep("v2-base-deploy", "Base: deploy the v2 relay", "The Base hop between the v2 vault and hub v6.", "~1.2M gas on Base",
    [P.relay], [[0]]));
  steps.push(deployStep("v2-rh-deploy", "Robinhood: deploy the v2 vault, sell router and buy router",
    "Same code as the live v5 vault and routers, bound to the new lane.", "~6.7M gas on Robinhood",
    [P.vault, P.sellRouter, P.buyRouter], [[0], [1, 2]]));

  // (c) Arc: list every v1 stock again on hub v6 with v5's own limits, pair each with its v1, quorum + fee + caps, wire LAST
  steps.push({
    id: "v2-arc-list", chainId: CHAIN.arc.id, gas: "3 x ~10.4M + ~1.2M + ~1.6M gas (~0.66 USDC)",
    title: "Arc: list the v2 Uni stocks (9 per transaction), pair each with its v1, set quorum + caps, then wire hub v6",
    desc: "Each v2 token copies its v1's name, symbol, decimals, stock and limits; hub v6 is wired to the v2 relay last.",
    status: async ({ read }) => {
      const c = read(CHAIN.arc.id);
      if (!(await has(c, hub))) return { done: false, note: "deploy first" };
      const ss = await v1Stocks(c);
      const v2 = await v2Of(c, hub, ss);
      const listed = v2.filter((a) => a !== ZERO).length;
      const paired = (await Promise.all(v2.map((a, i) => (a === ZERO ? false : rd(c, hub, "MirrorHubEvmV2", "legacyOf", [a]).then((x) => eq(x, ss[i].v1)))))).filter(Boolean).length;
      const [rs, q, sr] = await Promise.all([rd(c, hub, "MirrorHubEvmV2", "remoteSender"), rd(c, hub, "MirrorHubEvmV2", "fastSigner"), rd(c, hub, "MirrorHubEvmV2", "sellRouter")]);
      const wired = rs !== ZERO32;
      const cfg = eq(q, V1.quorumArc) && eq(sr, P.sellRouter.address);
      return { done: listed === ss.length && paired === ss.length && cfg && wired, note: `${listed}/${ss.length} listed · ${paired}/${ss.length} paired · ${cfg ? "quorum + sell router" : "quorum pending"} · ${wired ? "wired" : "not wired"}` };
    },
    build: async ({ read }) => {
      const c = read(CHAIN.arc.id);
      if (!(await has(c, hub))) throw new Error("Deploy hub v6 first: nothing was sent");
      const ss = await v1Stocks(c);
      const out: Batches = [];
      // 1. list, in hub v5's order, each with v5's live mint limit and min redeem (a pending loosening is not copied)
      let v2 = await v2Of(c, hub, ss);
      const todo = ss.filter((_, i) => v2[i] === ZERO);
      const rows = await Promise.all(todo.map(async (s) => {
        const [b, min] = (await Promise.all([rd(c, V1.hub, "MirrorHubEvm", "mintLimit", [s.v1]), rd(c, V1.hub, "MirrorHubEvm", "minRedeem", [s.v1])])) as [Bucket, bigint];
        return { name: s.name, symbol: s.symbol, decimals: s.decimals, underlying: s.underlying, mintCap: b[0], mintRatePerSec: b[2], minRedeem: min };
      }));
      if (rows.some((r) => r.mintCap === 0n)) throw new Error("A v1 stock already has a zero mint limit (was v1 cut first?): list v2 before step (d). Nothing was sent");
      for (const ch of chunks(rows, ARC_LIST_CHUNK)) out.push([{ to: hub, data: enc("MirrorHubEvmV2", "listStocks", [ch]) }]);
      if (out.length) return out; // the pairing below needs the new token addresses: run this step again once listed
      v2 = await v2Of(c, hub, ss);
      // 2. pair v2 -> v1 (one call), then quorum, fee, caps (copied from v5) and the sell router
      const legacy = await Promise.all(v2.map((a) => rd(c, hub, "MirrorHubEvmV2", "legacyOf", [a]) as Promise<Address>));
      const unpaired = ss.map((s, i) => i).filter((i) => legacy[i] === ZERO);
      if (unpaired.length) out.push([{ to: hub, data: enc("MirrorHubEvmV2", "setLegacyBatch", [unpaired.map((i) => v2[i]), unpaired.map((i) => ss[i].v1)]) }]);
      const cfg: Call[] = [];
      const [q, fb, ft, sr] = await Promise.all([rd(c, hub, "MirrorHubEvmV2", "fastSigner"), rd(c, hub, "MirrorHubEvmV2", "fastFeeBps"), rd(c, hub, "MirrorHubEvmV2", "fastFeeTo"), rd(c, hub, "MirrorHubEvmV2", "sellRouter")]);
      if (!eq(q, V1.quorumArc) && !(await rd(c, hub, "MirrorHubEvmV2", "fastSignerSet"))) cfg.push({ to: hub, data: enc("MirrorHubEvmV2", "setFastSigner", [V1.quorumArc]) });
      if (Number(fb) !== HUB_FAST_FEE_BPS || !eq(ft, OWNER)) cfg.push({ to: hub, data: enc("MirrorHubEvmV2", "setFastFee", [HUB_FAST_FEE_BPS, OWNER]) });
      for (let i = 0; i < ss.length; i++) {
        const [want, have, set] = (await Promise.all([rd(c, V1.hub, "MirrorHubEvm", "fastCap", [ss[i].v1]), rd(c, hub, "MirrorHubEvmV2", "fastCap", [v2[i]]), rd(c, hub, "MirrorHubEvmV2", "fastCapSet", [v2[i]])])) as [bigint, bigint, boolean];
        if (want > 0n && have === 0n && !set) cfg.push({ to: hub, data: enc("MirrorHubEvmV2", "setFastCap", [v2[i], want]) }); // a first cap applies at once
      }
      if (eq(sr, ZERO) && !(await rd(c, hub, "MirrorHubEvmV2", "sellRouterOff"))) cfg.push({ to: hub, data: enc("MirrorHubEvmV2", "setSellRouter", [P.sellRouter.address]) });
      for (const ch of chunks(cfg, CALL_CHUNK)) out.push(ch);
      // 3. wired LAST: until then nothing can mint on hub v6
      if ((await rd(c, hub, "MirrorHubEvmV2", "remoteSender")) === ZERO32) out.push([{ to: hub, data: enc("MirrorHubEvmV2", "wireRelay", [P.relay.address]) }]);
      return out;
    },
  });

  // (c) Base: wire the relay (one-shot) and fund its forward float
  steps.push({
    id: "v2-base-wire", chainId: CHAIN.base.id, gas: "~70k gas on Base + 0.004 ETH float",
    title: "Base: wire the v2 relay to the v2 vault + hub v6 and fund its float",
    desc: "One-shot wiring; the float pays the second CCIP hop of every v2 mint and release.",
    status: async ({ read }) => {
      const c = read(CHAIN.base.id);
      if (!(await has(c, P.relay.address))) return { done: false, note: "deploy first" };
      const [v, bal] = await Promise.all([rd(c, P.relay.address, "MirrorRelay", "vault"), c.getBalance({ address: P.relay.address })]);
      const wired = eq(v, P.vault.address);
      return { done: wired && bal >= RELAY_FLOAT_WEI, note: `${wired ? "wired" : "not wired"} · float ${(Number(bal) / 1e18).toFixed(4)} ETH` };
    },
    build: async ({ read }) => {
      const c = read(CHAIN.base.id);
      const out: Batches = [];
      const v = (await rd(c, P.relay.address, "MirrorRelay", "vault")) as Address;
      if (v === ZERO) out.push([{ to: P.relay.address, data: enc("MirrorRelay", "wire", [P.vault.address, hub]) }]);
      const bal = await c.getBalance({ address: P.relay.address });
      if (bal < RELAY_FLOAT_WEI) out.push([{ to: P.relay.address, data: "0x", value: RELAY_FLOAT_WEI - bal }]);
      return out;
    },
  });

  // (c) Robinhood: list the same underlyings with v1's release limits + min amounts, guardian, instant-sell quorum + caps, wire LAST
  steps.push({
    id: "v2-rh-list", chainId: CHAIN.robinhood.id, gas: "~4M gas on Robinhood",
    title: "Robinhood: list the stocks in the v2 vault, set guardian + instant-sell quorum and caps, then wire it",
    desc: "Copies the v1 vault's limits; the vault is wired last, after hub v6, so no deposit can arrive half-configured.",
    status: async ({ read }) => {
      const c = read(CHAIN.robinhood.id);
      const v = P.vault.address;
      if (!(await has(c, v))) return { done: false, note: "deploy first" };
      const ss = await v1Stocks(read(CHAIN.arc.id));
      const listed = (await Promise.all(ss.map((s) => rd(c, v, "MirrorVaultEvm", "tokenCfg", [s.underlying]).then((x) => (x as [boolean])[0])))).filter(Boolean).length;
      const [relay, q, to, g] = await Promise.all([rd(c, v, "MirrorVaultEvm", "relay"), rd(c, v, "MirrorVaultEvm", "fastSigner"), rd(c, v, "MirrorVaultEvm", "fastTo"), rd(c, v, "MirrorVaultEvm", "guardian")]);
      const fast = eq(q, V1.quorumRh) && eq(to, P.sellRouter.address) && eq(g, GUARDIAN);
      const wired = eq(relay, P.relay.address);
      return { done: listed === ss.length && fast && wired, note: `${listed}/${ss.length} listed · ${fast ? "guardian + quorum" : "quorum pending"} · ${wired ? "wired" : "not wired"}` };
    },
    build: async ({ read }) => {
      const c = read(CHAIN.robinhood.id);
      const v = P.vault.address;
      if ((await rd(read(CHAIN.arc.id), hub, "MirrorHubEvmV2", "remoteSender")) === ZERO32) throw new Error("Finish the Arc listing step first (hub v6 listed and wired): nothing was sent");
      const ss = await v1Stocks(read(CHAIN.arc.id));
      const out: Batches = [];
      const cfgs = await Promise.all(ss.map((s) => rd(c, v, "MirrorVaultEvm", "tokenCfg", [s.underlying]) as Promise<[boolean, boolean, bigint]>));
      const todo = ss.filter((_, i) => !cfgs[i][0]);
      const rows = await Promise.all(todo.map(async (s) => {
        const [cfg, b] = (await Promise.all([rd(c, V1.vault, "MirrorVaultEvm", "tokenCfg", [s.underlying]), rd(c, V1.vault, "MirrorVaultEvm", "releaseLimit", [s.underlying])])) as [[boolean, boolean, bigint], Bucket];
        return { u: s.underlying, min: cfg[0] ? cfg[2] : 10n ** BigInt(s.decimals) / 1000n, cap: b[0], rate: b[2] };
      }));
      for (const ch of chunks(rows, RH_LIST_CHUNK)) {
        out.push([{ to: v, data: enc("MirrorVaultEvm", "listTokens", [ch.map((r) => r.u), ch.map((r) => r.min), ch.map((r) => r.cap), ch.map((r) => r.rate)]) }]);
      }
      const fast: Call[] = [];
      if (!eq(await rd(c, v, "MirrorVaultEvm", "guardian"), GUARDIAN)) fast.push({ to: v, data: enc("MirrorVaultEvm", "setGuardian", [GUARDIAN]) });
      const [q, to] = await Promise.all([rd(c, v, "MirrorVaultEvm", "fastSigner"), rd(c, v, "MirrorVaultEvm", "fastTo")]);
      if (!eq(q, V1.quorumRh) || !eq(to, P.sellRouter.address)) fast.push({ to: v, data: enc("MirrorVaultEvm", "setFast", [V1.quorumRh, P.sellRouter.address]) });
      for (const s of ss) {
        const [want, have, set] = (await Promise.all([rd(c, V1.vault, "MirrorVaultEvm", "fastCap", [s.underlying]), rd(c, v, "MirrorVaultEvm", "fastCap", [s.underlying]), rd(c, v, "MirrorVaultEvm", "fastCapSet", [s.underlying])])) as [bigint, bigint, boolean];
        if (want > 0n && have === 0n && !set) fast.push({ to: v, data: enc("MirrorVaultEvm", "setFastCap", [s.underlying, want]) });
      }
      for (const ch of chunks(fast, CALL_CHUNK)) out.push(ch);
      if ((await rd(c, v, "MirrorVaultEvm", "relay")) === ZERO) out.push([{ to: v, data: enc("MirrorVaultEvm", "wireRelay", [P.relay.address]) }]);
      return out;
    },
  });

  // (d) cut v1 minting on hub v5: fast signer off + every v1 mint limit to 0 (instant; reopening would wait 2 days in public)
  steps.push({
    id: "v2-arc-cut-v1", chainId: CHAIN.arc.id, gas: "~1.1M gas (~0.02 USDC)",
    title: "Arc: stop v1 minting (hub v5 fast signer off, every v1 mint limit 0)",
    desc: "After this no new v1 Uni stock can be minted; existing v1 still transfers, redeems and converts to v2.",
    status: async ({ read }) => {
      const c = read(CHAIN.arc.id);
      const ss = await v1Stocks(c);
      const [fs, buckets] = await Promise.all([rd(c, V1.hub, "MirrorHubEvm", "fastSigner"), Promise.all(ss.map((s) => rd(c, V1.hub, "MirrorHubEvm", "mintLimit", [s.v1]) as Promise<Bucket>))]);
      const shut = buckets.filter((b) => b[0] === 0n && b[7] === 0n).length;
      return { done: eq(fs, ZERO) && shut === ss.length, note: `fast mint ${eq(fs, ZERO) ? "off" : "on"} · ${shut}/${ss.length} v1 mint limits at 0` };
    },
    build: async (ctx) => {
      const c = ctx.read(CHAIN.arc.id);
      if (!(await rd(ctx.read(CHAIN.robinhood.id), V1.vault, "MirrorVaultEvm", "depositsPaused"))) throw new Error("Pause v1 vault deposits first (step 1): nothing was sent");
      const f = await v1InFlight(ctx);
      if (f.pending.length) throw new Error(`${f.pending.length} v1 deposit(s) still in flight (ids ${f.pending.slice(0, 5).join(", ")}${f.pending.length > 5 ? "…" : ""}): wait for CCIP to land them (~40-60 min), then run again. Nothing was sent`);
      if ((await rd(c, hub, "MirrorHubEvmV2", "remoteSender").catch(() => ZERO32)) === ZERO32) throw new Error("Finish the v2 lane first (hub v6 listed and wired): nothing was sent");
      const ss = await v1Stocks(c);
      const calls: Call[] = [];
      if (!eq(await rd(c, V1.hub, "MirrorHubEvm", "fastSigner"), ZERO)) calls.push({ to: V1.hub, data: enc("MirrorHubEvm", "setFastSigner", [ZERO]) });
      for (const s of ss) {
        const b = (await rd(c, V1.hub, "MirrorHubEvm", "mintLimit", [s.v1])) as Bucket;
        if (b[0] !== 0n || b[7] !== 0n) calls.push({ to: V1.hub, data: enc("MirrorHubEvm", "tightenMintLimit", [s.v1, 0n, 0n]) });
      }
      return chunks(calls, CALL_CHUNK);
    },
  });

  // (e) the owner's own v1 balances -> v2, 1:1 (approve + convert per stock). No third-party wallet holds v1 (snapshot 2026-11-02).
  steps.push({
    id: "v2-arc-migrate", chainId: CHAIN.arc.id, gas: "~150k gas per stock held (~0.003 USDC)",
    title: "Arc: move this wallet's v1 Uni stocks to v2, 1:1",
    desc: "Locks each v1 balance in hub v6 and mints the same amount of v2; unconvert is always open as the way back.",
    status: async ({ read }) => {
      const c = read(CHAIN.arc.id);
      const ss = await v1Stocks(c);
      const bals = await Promise.all(ss.map((s) => c.readContract({ address: s.v1, abi: erc20Abi, functionName: "balanceOf", args: [OWNER] })));
      const held = ss.filter((_, i) => bals[i] > 0n);
      return { done: held.length === 0, note: held.length ? `v1 held: ${held.map((s) => s.symbol).join(", ")}` : "no v1 left in this wallet" };
    },
    build: async ({ read }) => {
      const c = read(CHAIN.arc.id);
      const cut = (await rd(c, V1.hub, "MirrorHubEvm", "fastSigner")) as Address;
      if (!eq(cut, ZERO)) throw new Error("Stop v1 minting first (previous step): nothing was sent");
      const ss = await v1Stocks(c);
      const v2 = await v2Of(c, hub, ss);
      const calls: Call[] = [];
      for (let i = 0; i < ss.length; i++) {
        const bal = await c.readContract({ address: ss[i].v1, abi: erc20Abi, functionName: "balanceOf", args: [OWNER] });
        if (bal === 0n) continue;
        if (v2[i] === ZERO || !eq(await rd(c, hub, "MirrorHubEvmV2", "legacyOf", [v2[i]]), ss[i].v1)) throw new Error(`${ss[i].symbol} v2 isn't listed and paired yet: nothing was sent`);
        const allow = await c.readContract({ address: ss[i].v1, abi: erc20Abi, functionName: "allowance", args: [OWNER, hub] });
        if (allow < bal) calls.push({ to: ss[i].v1, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [hub, bal] }) });
        calls.push({ to: hub, data: enc("MirrorHubEvmV2", "convert", [v2[i], bal]) });
      }
      return chunks(calls, CALL_CHUNK);
    },
  });

  // (f) phase 2: the oracle prices every v2 token before the site switches to them (a quote, a pair launch and the
  // keeper's pushes all need a live feed). First prices are the v1 token's own live oracle price (same underlying, 1:1),
  // read when the step is built; the keeper keeps both fresh after that.
  steps.push({
    id: "v2-arc-prices", chainId: CHAIN.arc.id, gas: "~1 tx configure + 1 tx per 30 prices (~0.02 USDC)",
    title: "Arc: on-chain prices for the v2 Uni stocks (phase 2)",
    desc: "Turns on an oracle feed for each v2 token and sets its first price to its v1 twin's live price, so the site can switch to v2.",
    // done when every stock the SITE lists is priced: the others have no live v1 price to copy (the keeper only prices
    // the site's list), and they get one when they are listed
    status: async ({ read }) => {
      const c = read(CHAIN.arc.id);
      const ss = await v1Stocks(c);
      const v2 = await v2Of(c, hub, ss);
      const listedUnder = new Set(Object.values(live.assets as Record<string, { underlying: string }>).map((a) => a.underlying.toLowerCase()));
      const want = ss.flatMap((x, i) => (listedUnder.has(x.underlying.toLowerCase()) && v2[i] !== ZERO ? [v2[i]] : []));
      const priced = await Promise.all(want.map((t) => rd(c, ORACLE, "MirrorOracle", "priceOf", [t]).then((x) => (x as unknown as [bigint])[0] > 0n).catch(() => false)));
      const n = priced.filter(Boolean).length;
      return { done: want.length > 0 && n === want.length, note: `${n}/${want.length} listed v2 stocks priced` };
    },
    build: async ({ read }) => {
      const c = read(CHAIN.arc.id);
      const ss = await v1Stocks(c);
      const v2 = await v2Of(c, hub, ss);
      const out: Batches = [];
      const listed = ss.map((s, i) => ({ s, t: v2[i] })).filter((x) => x.t !== ZERO);
      const feeds = await Promise.all(listed.map((x) => rd(c, ORACLE, "MirrorOracle", "feeds", [x.t]).then((f) => Number((f as unknown as unknown[])[5])).catch(() => 0)));
      const unconf = listed.filter((_, i) => feeds[i] === 0).map((x) => x.t);
      if (unconf.length) out.push([{ to: ORACLE, data: enc("MirrorOracle", "configure", [unconf, ORACLE_HEARTBEAT_S]) }]);
      const firsts: { token: Address; price: bigint }[] = [];
      for (const x of listed) {
        const p2 = (await rd(c, ORACLE, "MirrorOracle", "priceOf", [x.t]).catch(() => [0n])) as unknown as [bigint];
        if (p2[0] > 0n) continue;
        const p1 = (await rd(c, ORACLE, "MirrorOracle", "priceOf", [x.s.v1]).catch(() => [0n, 0n, false])) as unknown as [bigint, bigint, boolean];
        if (p1[0] > 0n && p1[2]) firsts.push({ token: x.t, price: p1[0] });
      }
      const now = BigInt(Math.floor(Date.now() / 1000) - 30);
      for (const ch of chunks(firsts, 30)) out.push([{ to: ORACLE, data: enc("MirrorOracle", "confirmPrices", [ch.map((x) => x.token), ch.map((x) => x.price), ch.map(() => now)]) }]);
      return out;
    },
  });

  // (g) leftovers of the retired lanes (audit 2026-11-02 #7, #8): the desk only serves the retired v1 hub (every fill would
  // revert NotListed), so it is halted; the gas floats left on the retired Base relays and Robinhood buy routers go home.
  const DESK = live.desk as Address;
  steps.push({
    id: "v2-arc-desk-halt", chainId: CHAIN.arc.id, gas: "~30k gas (~0.001 USDC)",
    title: "Arc: halt the retired v1 desk",
    desc: "The desk only knows the v1 hub, so every fill reverts; halting it makes that explicit. The site doesn't use it.",
    status: async ({ read }) => {
      const h = Boolean(await rd(read(CHAIN.arc.id), DESK, "MirrorDesk", "halted"));
      return { done: h, note: h ? "halted" : "open" };
    },
    build: async ({ read }) => (Boolean(await rd(read(CHAIN.arc.id), DESK, "MirrorDesk", "halted")) ? [] : [[{ to: DESK, data: enc("MirrorDesk", "setHalted", [true]) }]]),
  });
  const DUST_MIN = 10n ** 12n; // below this a withdrawal costs more gas than it returns
  steps.push({
    id: "v2-base-dust", chainId: CHAIN.base.id, gas: "~35k gas on Base per relay",
    title: "Base: take the gas floats back from the retired relays",
    desc: "The v4 and v1 relays carried the old lanes' CCIP hops; what's left of their ETH float goes back to this wallet.",
    status: async ({ read }) => {
      const c = read(CHAIN.base.id);
      const bals = await Promise.all(RETIRED_RELAYS.map((a) => c.getBalance({ address: a })));
      const left = bals.reduce((x, b) => x + b, 0n);
      return { done: bals.every((b) => b < DUST_MIN), note: `${(Number(left) / 1e18).toFixed(5)} ETH left` };
    },
    build: async ({ read }) => {
      const c = read(CHAIN.base.id);
      const calls: Call[] = [];
      for (const a of RETIRED_RELAYS) {
        const b = await c.getBalance({ address: a });
        if (b >= DUST_MIN) calls.push({ to: a, data: enc("MirrorRelay", "withdrawFloat", [OWNER, b]) });
      }
      return calls.length ? [calls] : [];
    },
  });
  steps.push({
    id: "v2-rh-dust", chainId: CHAIN.robinhood.id, gas: "~35k gas on Robinhood per router",
    title: "Robinhood: sweep the retired buy routers",
    desc: "CCIP fee refunds left ETH in the v4 and v1 buy routers; each sweep sends it back to this wallet.",
    status: async ({ read }) => {
      const c = read(CHAIN.robinhood.id);
      const bals = await Promise.all(RETIRED_BUY_ROUTERS.map((a) => c.getBalance({ address: a })));
      const left = bals.reduce((x, b) => x + b, 0n);
      return { done: bals.every((b) => b < DUST_MIN), note: `${(Number(left) / 1e18).toFixed(6)} ETH left` };
    },
    build: async ({ read }) => {
      const c = read(CHAIN.robinhood.id);
      const calls: Call[] = [];
      for (const a of RETIRED_BUY_ROUTERS) if ((await c.getBalance({ address: a })) >= DUST_MIN) calls.push({ to: a, data: enc("MirrorBuyRouter", "sweep", [ZERO, OWNER]) });
      return calls.length ? [calls] : [];
    },
  });

  return steps;
}
