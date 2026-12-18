import "server-only";
// MIRRORS of Arc tokens on Starknet, for STARKPad (board, pickers, terminal, the Mirror tab): every UniWarpHub route on
// Arc whose only other member is a Starknet copy (lib/multichain/starknet.ts), found from the hub's RouteDeployed events
// (scanned incrementally, cursor in KV) and CHECKED on Starknet before it is listed: Hyperlane's synthetic class, no
// owner, UniPad's ISM, the route's own router, no more copies than are locked on Arc (checkStarknetMember). One mirror per
// Arc token: the platform owner's route, else the oldest route that checks out (a stranger's copy is as safe as any once
// it checks out: it can only mint against tokens locked on Arc).
import { createPublicClient, decodeEventLog, erc20Abi, http, type Address, type Hex } from "viem";
import { clientsFor } from "../client";
import { HUB_ABI, HUB_MAINNET, HUB_MAINNET_CHAINS } from "../../generated/uniWarpHub";
import { HYP_COLLATERAL_CODE, HYP_SYNTHETIC_CODE } from "../../generated/hyperlaneCode";
import { PLATFORM_OWNER, fromBytes32, hubRouterAddresses, specSalt, type RouteSpec } from "../../multichain/core";
import { STARKNET_WARP, checkStarknetMember, normSn, starknetCopyMeta, type StarknetMemberRead } from "../../multichain/starknet";
import { decodeString, hexFelt } from "../../starknet/encode";
import { kvLoad, kvSave } from "../kv";
import { snCall, snRpc } from "./rpc";

const ARC = 5042;
/** The hub's first block on Arc (deploy tx 0x5e2f5d7a…8735, 2026-11-03). */
const HUB_ARC_BLOCK = 29_329_505n;
const STEP = 50_000n;
const W = STARKNET_WARP.mainnet;
const ARC_RPC = process.env.MULTICHAIN_RELAY_ARC_RPC || "https://rpc.mainnet.arc.io";

export interface MirrorToken {
  copy: string; // the Starknet copy (an ERC-20 there)
  arcToken: Address;
  name: string; // the Arc token's (the route spec's)
  symbol: string;
  /** The Starknet copy's own name / symbol: S- names for a Uni stock (owner rule 2026-12-09), else the same as above. */
  copyName: string;
  copySymbol: string;
  decimals: number;
  arcRouter: Address; // the route's home router on Arc (locks the token)
  deployer: Address;
  salt: Hex;
  block: number;
  locked: string; // on Arc, wei
  supply: string; // copies on Starknet, wei
  spec: { home: number; homeToken: Hex; deployer: Address; name: string; symbol: string; decimals: number; evm: number[]; ext: { domain: number; router: Hex; gas: string }[] };
}

interface Found { spec: RouteSpec; salt: Hex; deployer: Address; router: Address; block: number }
interface Store { cursor: string; found: (Omit<Found, "spec"> & { spec: MirrorToken["spec"] })[] }
const KEY = "starknet:mirrors:v1";
const toJson = (s: RouteSpec): MirrorToken["spec"] => ({ ...s, evm: [...s.evm], ext: s.ext.map((x) => ({ ...x, gas: x.gas.toString() })) });
const fromJson = (s: MirrorToken["spec"]): RouteSpec => ({ ...s, evm: [...s.evm], ext: s.ext.map((x) => ({ ...x, gas: BigInt(x.gas) })) });

const u256 = (r: string[], i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);

/** Hub routes on Arc with exactly Arc + Starknet, scanned from the last cursor. */
async function scan(store: Store): Promise<Store> {
  const logs0 = createPublicClient({ transport: http(ARC_RPC) });
  const app = clientsFor("arc-mainnet").publicClient;
  const head = await app.getBlockNumber();
  let from = BigInt(store.cursor || HUB_ARC_BLOCK);
  const found = [...store.found];
  while (from <= head) {
    const to = from + STEP - 1n > head ? head : from + STEP - 1n;
    // the public endpoint takes big log windows; the app client (failover) when it throttles
    const logs = await logs0.getLogs({ address: HUB_MAINNET, fromBlock: from, toBlock: to }).catch(() => app.getLogs({ address: HUB_MAINNET, fromBlock: from, toBlock: to }));
    for (const l of logs) {
      try {
        const ev = decodeEventLog({ abi: HUB_ABI, data: l.data, topics: l.topics });
        if (ev.eventName !== "RouteDeployed") continue;
        const a = ev.args as unknown as { salt: Hex; deployer: Address; router: Address; spec: RouteSpec };
        const spec: RouteSpec = { ...a.spec, evm: [...a.spec.evm], ext: a.spec.ext.map((x) => ({ ...x })) };
        // the StarkPad mirror shape: home Arc, Arc the only EVM member, Starknet the only other one
        if (spec.home !== ARC || spec.evm.length !== 1 || spec.evm[0] !== ARC || spec.ext.length !== 1 || spec.ext[0].domain !== W.domain) continue;
        if (specSalt(spec) !== a.salt) continue;
        if (found.some((f) => f.salt === a.salt)) continue;
        found.push({ spec: toJson(spec), salt: a.salt, deployer: a.deployer, router: a.router, block: Number(l.blockNumber) });
      } catch { /* another event */ }
    }
    from = to + 1n;
  }
  return { cursor: from.toString(), found };
}

async function readCopy(addr: string): Promise<StarknetMemberRead | null> {
  const classHash = await snRpc<string>("starknet_getClassHashAt", { block_id: "latest", contract_address: addr }).catch(() => null);
  if (!classHash) return null;
  const one = (fn: string, cd: (string | number)[] = []) => snCall(addr, fn, cd).catch(() => null);
  const [owner, ism, hook, mailbox, dec, name, symbol, domains, ts, r, g] = await Promise.all([
    one("owner"), one("interchain_security_module"), one("get_hook"), one("mailbox"), one("decimals"), one("name"), one("symbol"), one("domains"), one("total_supply"), one("routers", [ARC]), one("destination_gas", [ARC]),
  ]);
  return {
    classHash, owner: owner?.[0] ?? null, ism: ism?.[0] ?? null, hook: hook?.[0] ?? null, mailbox: mailbox?.[0] ?? null,
    decimals: dec ? Number(dec[0]) : null, name: name ? decodeString(name) : null, symbol: symbol ? decodeString(symbol) : null,
    domains: domains ? domains.slice(1).map(Number) : null,
    routers: { [ARC]: r ? hexFelt(u256(r)) : null }, gas: { [ARC]: g ? u256(g) : null }, totalSupply: ts ? u256(ts) : null,
  };
}

/** A found route, checked now; null when its copy doesn't check out (or isn't deployed yet). */
async function check(f: Found): Promise<MirrorToken | null> {
  const pc = clientsFor("arc-mainnet").publicClient;
  const routers = hubRouterAddresses(f.spec, HUB_MAINNET_CHAINS, HUB_MAINNET, HYP_COLLATERAL_CODE, HYP_SYNTHETIC_CODE);
  if (routers[ARC]?.toLowerCase() !== f.router.toLowerCase()) return null;
  const arcToken = fromBytes32(f.spec.homeToken);
  const copy = normSn(f.spec.ext[0].router);
  // a read that FAILED throws (the route is "unread", never "no mirror": review 2026-11-03)
  const [locked, read] = await Promise.all([
    pc.readContract({ address: arcToken, abi: erc20Abi, functionName: "balanceOf", args: [f.router] }),
    readCopy(copy),
  ]);
  if (read && (read.owner === null || read.totalSupply === null || read.ism === null)) throw new Error("the copy's reads failed");
  // a Uni stock's copy must carry its S- names (starknetCopyMeta); any other copy home's, as before
  const problems = checkStarknetMember(read, { net: "mainnet", home: ARC, homeToken: arcToken, name: f.spec.name, symbol: f.spec.symbol, decimals: f.spec.decimals, routers: { [ARC]: f.router }, maxSupply: locked });
  if (problems.length) return null;
  const meta = starknetCopyMeta({ home: ARC, homeToken: arcToken, name: f.spec.name, symbol: f.spec.symbol });
  return {
    copy, arcToken, name: f.spec.name, symbol: f.spec.symbol, copyName: meta.name, copySymbol: meta.symbol, decimals: f.spec.decimals, arcRouter: f.router, deployer: f.deployer,
    salt: f.salt, block: f.block, locked: locked.toString(), supply: (read!.totalSupply ?? 0n).toString(), spec: toJson(f.spec),
  };
}

/** Throwaway test tokens (the 2026-11-03 mainnet dust runs): checked like any mirror, never listed publicly. */
export const HIDDEN_MIRRORS = ["0xf4e4f7e51640581e551b589ebe4b3297b89fb858"];
export const publicMirrors = <T extends { arcToken: string }>(l: T[]) => l.filter((m) => !HIDDEN_MIRRORS.includes(m.arcToken.toLowerCase()));

/** One mirror per Arc token: the platform owner's, else the oldest that checks out. Pure (tested). */
export function pickMirror<T extends { deployer: string; block: number }>(checked: T[]): T | null {
  return checked.find((m) => m.deployer.toLowerCase() === PLATFORM_OWNER) ?? [...checked].sort((a, b) => a.block - b.block)[0] ?? null;
}

let memo: { at: number; list: MirrorToken[]; complete: boolean } | null = null;
let inflight: Promise<{ list: MirrorToken[]; complete: boolean }> | null = null;

/** `complete` is false when any route couldn't be checked (an RPC failed): then a token missing from the list may
 *  still have a mirror, and nothing may offer to create a second one. */
async function build(): Promise<{ list: MirrorToken[]; complete: boolean }> {
  const stored = await kvLoad<Store | null>(KEY, null).catch(() => null);
  const store = await scan(stored ?? { cursor: "", found: [] });
  await kvSave(KEY, store).catch(() => {});
  let complete = true;
  const checked = (await Promise.all(store.found.map((f) => check({ ...f, spec: fromJson(f.spec) }).catch(() => { complete = false; return null; })))).filter((m): m is MirrorToken => !!m);
  const byToken = new Map<string, MirrorToken[]>();
  for (const m of checked) byToken.set(m.arcToken.toLowerCase(), [...(byToken.get(m.arcToken.toLowerCase()) ?? []), m]);
  return { list: [...byToken.values()].map((ms) => pickMirror(ms)!).sort((a, b) => b.block - a.block), complete };
}

/** Every checked mirror and whether the list is complete, refreshed at most once a minute. A failed build serves the
 *  last good list, or an EMPTY list marked incomplete (never "no mirrors" as a fact). */
export async function mirrorStatus(): Promise<{ list: MirrorToken[]; complete: boolean }> {
  if (memo && Date.now() - memo.at < 60_000) return memo;
  inflight ??= build()
    .then((r) => { memo = { at: Date.now(), ...r }; return r; })
    .catch(() => (memo ? { list: memo.list, complete: memo.complete } : { list: [], complete: false }))
    .finally(() => { inflight = null; });
  return memo ?? inflight;
}
export const mirrorTokens = async (): Promise<MirrorToken[]> => (await mirrorStatus()).list;

/** The mirror of one Arc token, or of one Starknet copy. */
export async function mirrorOf(q: { arcToken?: string; copy?: string }): Promise<MirrorToken | null> {
  const list = await (memo ? Promise.resolve(memo.list) : mirrorTokens());
  return list.find((m) => (q.arcToken && m.arcToken.toLowerCase() === q.arcToken.toLowerCase()) || (q.copy && BigInt(m.copy) === BigInt(q.copy))) ?? null;
}
