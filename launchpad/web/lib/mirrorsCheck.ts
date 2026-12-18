// Is every Uni stock paired to and backed by its PARENT token? Read from the chains, never from our
// files: for each planned mirror (lib/mirrorsDeploy.ts), on Arc the token must name its parent as
// `underlying` and the hub must map the parent back to it (same decimals, Uni+ticker symbol); on the
// parent's chain the vault must list the parent with a release limit and hold at least the mirror's
// supply of it; the on-chain price must be fresh and within the desk's band of the parent's live
// market price. Used by /owner.
import { erc20Abi, type Address, type PublicClient } from "viem";
import type { Plan } from "@/lib/mirrorsDeploy";

const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
const tokenAbi = [
  { type: "function", name: "underlying", stateMutability: "view", inputs: [], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;
const hubAbi = [{ type: "function", name: "mirrorOf", stateMutability: "view", inputs: [{ type: "bytes32" }], outputs: [{ type: "address" }] }] as const;
const oracleAbi = [{ type: "function", name: "priceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }, { type: "uint256" }, { type: "bool" }] }] as const;
const vaultAbi = [
  { type: "function", name: "tokenCfg", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }, { type: "bool" }, { type: "uint256" }] },
  { type: "function", name: "releaseLimitAvailable", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

export interface MirrorCheckRow {
  symbol: string;
  mirrorSymbol: string;
  token: string;
  parent: string;
  /** Problems found (empty = paired and backed). "unread" entries are reads that didn't answer. */
  issues: string[];
  supply: bigint | null;
  reserve: bigint | null;
}

const pad32 = (a: string) => ("0x" + a.slice(2).toLowerCase().padStart(64, "0")) as `0x${string}`;
const lc = (a: unknown) => String(a ?? "").toLowerCase();

/** `prices`: USD per whole raw token of each parent, by ticker (live market). `bandBps`: desk band. */
export async function checkMirrors(p: { plan: Plan; arc: PublicClient; parent: (source: string) => PublicClient; prices: Record<string, number>; bandBps?: number }): Promise<MirrorCheckRow[]> {
  const { plan } = p;
  const band = p.bandBps ?? 300;
  const A = plan.assets;
  const arcCalls = A.flatMap((a) => [
    { address: a.token, abi: tokenAbi, functionName: "underlying" },
    { address: a.token, abi: tokenAbi, functionName: "symbol" },
    { address: a.token, abi: tokenAbi, functionName: "decimals" },
    { address: a.token, abi: tokenAbi, functionName: "totalSupply" },
    { address: plan.hub[a.source].address, abi: hubAbi, functionName: "mirrorOf", args: [pad32(a.underlying)] },
    { address: plan.oracle.address, abi: oracleAbi, functionName: "priceOf", args: [a.token] },
  ] as const);
  const arcR = (await p.arc.multicall({ multicallAddress: MULTICALL3, contracts: arcCalls as never, allowFailure: true })) as unknown[];
  const bySource = new Map<string, typeof A>();
  for (const a of A) bySource.set(a.source, [...(bySource.get(a.source) ?? []), a]);
  const parentR = new Map<string, { cfg: unknown; lim: unknown; bal: unknown; psym: unknown; pdec: unknown }>();
  for (const [src, rows] of bySource) {
    const vault = plan.vault[src as keyof Plan["vault"]].address;
    const r = (await p.parent(src).multicall({
      multicallAddress: MULTICALL3,
      allowFailure: true,
      contracts: rows.flatMap((a) => [
        { address: vault, abi: vaultAbi, functionName: "tokenCfg", args: [a.underlying as Address] },
        { address: vault, abi: vaultAbi, functionName: "releaseLimitAvailable", args: [a.underlying as Address] },
        { address: a.underlying as Address, abi: erc20Abi, functionName: "balanceOf", args: [vault] },
        { address: a.underlying as Address, abi: erc20Abi, functionName: "symbol" },
        { address: a.underlying as Address, abi: erc20Abi, functionName: "decimals" },
      ]) as never,
    })) as unknown[];
    rows.forEach((a, i) => parentR.set(a.symbol, { cfg: r[i * 5], lim: r[i * 5 + 1], bal: r[i * 5 + 2], psym: r[i * 5 + 3], pdec: r[i * 5 + 4] }));
  }
  type R = { status: "success" | "failure"; result?: unknown };
  const ok = (x: unknown): x is R & { status: "success" } => (x as R)?.status === "success";
  return A.map((a, i) => {
    const issues: string[] = [];
    const [und, sym, dec, sup, mo, pr] = arcR.slice(i * 6, i * 6 + 6) as R[];
    const pp = parentR.get(a.symbol);
    if (!ok(und)) issues.push("unread: mirror token");
    else if (lc(und.result) !== pad32(a.underlying)) issues.push(`token's underlying is ${und.result}, not the parent`);
    if (ok(sym) && sym.result !== a.mirrorSymbol) issues.push(`symbol ${sym.result} ≠ ${a.mirrorSymbol}`);
    if (ok(mo) && lc(mo.result) !== lc(a.token)) issues.push(`hub maps the parent to ${mo.result}, not this token`);
    if (!ok(mo)) issues.push("unread: hub");
    if (pp && ok(pp.pdec) && ok(dec) && Number(pp.pdec.result) !== Number(dec.result)) issues.push(`decimals ${dec.result} ≠ parent's ${pp.pdec.result}`);
    if (pp && ok(pp.psym) && !String(pp.psym.result).toUpperCase().startsWith(a.symbol.replace(/\..*$/, "").toUpperCase())) issues.push(`parent symbol is ${pp.psym.result}`);
    if (!pp || !ok(pp.cfg)) issues.push("unread: vault");
    else if (!(pp.cfg.result as unknown[])[0]) issues.push("vault doesn't list the parent");
    if (pp && ok(pp.lim) && (pp.lim.result as bigint) === 0n) issues.push("vault release limit is 0");
    const supply = ok(sup) ? (sup.result as bigint) : null;
    const reserve = pp && ok(pp.bal) ? (pp.bal.result as bigint) : null;
    if (supply !== null && reserve !== null && reserve < supply) issues.push(`UNDER-BACKED: vault holds ${reserve}, supply ${supply}`);
    if (!ok(pr)) issues.push("unread: oracle");
    else {
      const [price, , fresh] = pr.result as [bigint, bigint, boolean];
      if (price === 0n) issues.push("no on-chain price");
      else {
        if (!fresh) issues.push("on-chain price stale (the price reporter needs gas)");
        const live = p.prices[a.symbol];
        if (live > 0) {
          const off = Math.abs(Number(price) / 1e8 - live) / live;
          if (off * 10_000 > band) issues.push(`on-chain $${(Number(price) / 1e8).toFixed(2)} is ${(off * 100).toFixed(1)}% off the parent's $${live.toFixed(2)}`);
        }
      }
    }
    return { symbol: a.symbol, mirrorSymbol: a.mirrorSymbol, token: a.token, parent: a.underlying, issues, supply, reserve };
  });
}
