"use client";
// /owner/elysium, bulk: the first 10 Uni stocks mirrored to Elysium (owner 2026-11-03: "let's go for it .. let's start
// with 10 stocks initially"). The SAME route the single-token flow above builds (Arc home router locks the stock,
// HyperEVM member mints it over Hyperlane, Elysium's canonical bridge carries it on), for every stock at once:
//   1. HyperEVM: each stock's member (ownerless; big blocks + hub + UniWarpMember come first, from the steps above);
//   2. Arc: each stock's route;
//   3. a dust move per stock (a few raw units: Arc -> HyperEVM, then into Elysium, which deploys its Elysium copy).
// Every step is read back from the chains, so a run resumes where they are. Redeeming a Uni stock for the real share
// stays on Arc: a copy on Elysium comes back first (Elysium's exit waits its challenge period).
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { encodeAbiParameters, encodeFunctionData, erc20Abi, formatEther, getAddress, maxUint256, parseAbi, type Address, type Hex } from "viem";
import { getPublicClient, readContract, sendTransaction, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import { buildSpec, hubRouterAddress, memberRouterAddress, toBytes32, HYPEREVM_DOMAIN, type RouteSpec } from "@/lib/multichain/core";
import { ELYSIUM } from "@/lib/multichain/elysium";
import { mirrorDeploymentFor } from "@/lib/mirrors";
import { HUB_MAINNET, HUB_MAINNET_CHAINS } from "@/lib/generated/uniWarpHub";
import { MEMBER_CHAINS } from "@/lib/generated/uniWarpMember";
import { HYP_COLLATERAL_CODE, HYP_SYNTHETIC_CODE } from "@/lib/generated/hyperlaneCode";

/** The first 10: the deepest Robinhood-backed names (measured 2026-11-03: round trip <= ~1% at $10k). */
export const ELYSIUM_FIRST_STOCKS = ["TSLA", "NVDA", "AAPL", "MSFT", "GOOGL", "META", "SPY", "QQQ", "MSTR", "MU"] as const;

const ARC = 5042;
const HY = HYPEREVM_DOMAIN;
const E = ELYSIUM.mainnet;
const ELY = E.chainId!;
const ARC_MAILBOX = HUB_MAINNET_CHAINS.find((c) => c.domain === ARC)!.mailbox;
const MEMBER = MEMBER_CHAINS.find((c) => c.domain === HY)!;
const SMALL_BLOCK_GAS = 2_000_000n;
/** The dust each stock sends through (raw units: 1e12 = 0.000001 of an 18-dp share). */
const DUST = 10n ** 12n;

const SPEC_T = "(uint32 home, bytes32 homeToken, address deployer, string name, string symbol, uint8 decimals, uint32[] evm, (uint32 domain, bytes32 router, uint256 gas)[] ext)";
const HUB = parseAbi([`function deployRoute(bytes collateralCode, bytes syntheticCode, ${SPEC_T} spec) returns (address)`]);
const MEM = parseAbi([`function deployMember(bytes collateralCode, bytes syntheticCode, ${SPEC_T} spec) returns (address)`]);
const WARP = parseAbi(["function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) payable returns (bytes32)", "function quoteGasPayment(uint32 destination) view returns (uint256)"]);
const L1R = parseAbi(["function getGateway(address) view returns (address)", "function calculateL2TokenAddress(address) view returns (address)", "function outboundTransferCustomRefund(address token, address refundTo, address to, uint256 amount, uint256 maxGas, uint256 gasPriceBid, bytes data) payable returns (bytes)"]);
const L1G = parseAbi(["function getOutboundCalldata(address token, address from, address to, uint256 amount, bytes data) view returns (bytes)"]);
const INBOX = parseAbi(["function calculateRetryableSubmissionFee(uint256 dataLength, uint256 baseFee) view returns (uint256)"]);

const pub = (chainId: number) => getPublicClient(wagmiConfig, { chainId: chainId as never })!;
const write = (a: Record<string, unknown>) => writeContract(wagmiConfig, a as never) as Promise<Hex>;
const hasCode = async (chainId: number, a: Address) => ((await pub(chainId).getCode({ address: a }).catch(() => "0x")) ?? "0x") !== "0x";
const bal = (chainId: number, t: Address, who: Address) => readContract(wagmiConfig, { chainId: chainId as never, address: t, abi: erc20Abi, functionName: "balanceOf", args: [who] }).catch(() => 0n);
const sup = (chainId: number, t: Address) => readContract(wagmiConfig, { chainId: chainId as never, address: t, abi: erc20Abi, functionName: "totalSupply" }).catch(() => 0n);

/** The page's own route (Arc home + HyperEVM member), deployed by `deployer`: the same addresses the single flow shows. */
export function routeFor(token: Address, meta: { name: string; symbol: string; decimals: number }, deployer: Address) {
  const served = HUB_MAINNET_CHAINS.map((x) => x.domain);
  let spec: RouteSpec = buildSpec({ home: ARC, token, ...meta, deployer }, [ARC], [{ domain: HY, router: `0x${"11".repeat(32)}` as Hex, gas: 120_000n }], served);
  const hyR = memberRouterAddress(spec, HY, MEMBER.member as Address, MEMBER.mailbox, HYP_SYNTHETIC_CODE);
  spec = { ...spec, ext: [{ domain: HY, router: toBytes32(hyR), gas: 120_000n }] };
  return { spec, hyR, arcR: hubRouterAddress(spec, ARC, ARC_MAILBOX, HUB_MAINNET, HYP_COLLATERAL_CODE, HYP_SYNTHETIC_CODE) };
}

interface Row {
  symbol: string; token: Address; spec: RouteSpec; hyR: Address; arcR: Address;
  member: boolean; arcRoute: boolean; held: bigint; hyMine: bigint; hySupply: bigint; elySupply: bigint;
}

export function ElysiumStocksBulk({ bigBlocks }: { bigBlocks: boolean }) {
  const { address } = useAccount();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [infra, setInfra] = useState<{ hub: boolean; memberCt: boolean } | null>(null);
  const [busy, setBusy] = useState("");
  const [log, setLog] = useState<string[]>([]);
  const say = (m: string) => setLog((l) => [...l.slice(-20), m]);
  const stocks = useMemo(() => (mirrorDeploymentFor(ARC)?.stocks ?? []).filter((s) => (ELYSIUM_FIRST_STOCKS as readonly string[]).includes(s.symbol)), []);

  const refresh = useCallback(async () => {
    if (!address) return;
    const me = getAddress(address);
    const [hub, memberCt] = await Promise.all([hasCode(HY, HUB_MAINNET), hasCode(HY, MEMBER.member as Address)]);
    setInfra({ hub, memberCt });
    const out = await Promise.all(stocks.map(async (s): Promise<Row | null> => {
      const token = getAddress(s.token);
      const [name, symbol, decimals] = await Promise.all(["name", "symbol", "decimals"].map((f) => readContract(wagmiConfig, { chainId: ARC, address: token, abi: erc20Abi, functionName: f as "name" }).catch(() => null)));
      if (name == null || symbol == null || decimals == null) return null;
      const r = routeFor(token, { name: String(name), symbol: String(symbol), decimals: Number(decimals) }, me);
      const [member, arcRoute, held] = await Promise.all([hasCode(HY, r.hyR), hasCode(ARC, r.arcR), bal(ARC, token, me)]);
      const [hyMine, hySupply] = member ? await Promise.all([bal(HY, r.hyR, me), sup(HY, r.hyR)]) : [0n, 0n];
      const l2 = member ? await readContract(wagmiConfig, { chainId: HY, address: E.l1GatewayRouter!, abi: L1R, functionName: "calculateL2TokenAddress", args: [r.hyR] }).catch(() => null) : null;
      const elySupply = l2 && (await hasCode(ELY, l2)) ? await sup(ELY, l2) : 0n;
      return { symbol: s.mirrorSymbol, token, ...r, member, arcRoute, held, hyMine, hySupply, elySupply };
    }));
    setRows(out.filter((x): x is Row => !!x));
  }, [address, stocks]);
  useEffect(() => { void refresh(); }, [refresh]);

  async function hyperTx(req: { to: Address; data: Hex; value?: bigint }) {
    await ensureChain(HY);
    const gas = await pub(HY).estimateGas({ account: address!, ...req });
    if (gas > SMALL_BLOCK_GAS && !bigBlocks) throw new Error(`This needs ${(Number(gas) / 1e6).toFixed(1)}M gas: turn on big blocks first (step 1a above).`);
    const h = await sendTransaction(wagmiConfig, { chainId: HY, account: address!, ...req, gas: (gas * 13n) / 10n } as never);
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: HY, hash: h, timeout: 300_000 });
    if (rc.status !== "success") throw new Error(`Reverted: ${h}`);
    return h;
  }

  async function runAll(label: string, todo: Row[], one: (r: Row) => Promise<void>) {
    setBusy(label);
    try {
      for (const r of todo) { say(`${label}: ${r.symbol}…`); await one(r); say(`${label}: ${r.symbol} ✓`); }
    } catch (e) {
      say(`FAILED ${label}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    } finally { setBusy(""); void refresh(); }
  }

  const deployMembers = () => runAll("member", (rows ?? []).filter((r) => !r.member), async (r) => {
    await hyperTx({ to: MEMBER.member as Address, data: encodeFunctionData({ abi: MEM, functionName: "deployMember", args: [HYP_COLLATERAL_CODE as Hex, HYP_SYNTHETIC_CODE as Hex, r.spec as never] }) });
  });
  const deployRoutes = () => runAll("route", (rows ?? []).filter((r) => r.member && !r.arcRoute), async (r) => {
    await ensureChain(ARC);
    const h = await write({ chainId: ARC, account: address!, address: HUB_MAINNET, abi: HUB, functionName: "deployRoute", args: [HYP_COLLATERAL_CODE as Hex, HYP_SYNTHETIC_CODE as Hex, r.spec as never] });
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: ARC, hash: h, timeout: 300_000 });
    if (rc.status !== "success") throw new Error(`Reverted: ${h}`);
  });
  const dustOut = () => runAll("Arc → HyperEVM", (rows ?? []).filter((r) => r.arcRoute && r.hySupply === 0n && r.held >= DUST), async (r) => {
    await ensureChain(ARC);
    const al = await readContract(wagmiConfig, { chainId: ARC, address: r.token, abi: erc20Abi, functionName: "allowance", args: [address!, r.arcR] });
    if (al < DUST) { const a = await write({ chainId: ARC, account: address!, address: r.token, abi: erc20Abi, functionName: "approve", args: [r.arcR, maxUint256] }); await waitForTransactionReceipt(wagmiConfig, { chainId: ARC, hash: a }); }
    const fee = await readContract(wagmiConfig, { chainId: ARC, address: r.arcR, abi: WARP, functionName: "quoteGasPayment", args: [HY] });
    const h = await write({ chainId: ARC, account: address!, address: r.arcR, abi: WARP, functionName: "transferRemote", args: [HY, toBytes32(address!), DUST], value: fee });
    await waitForTransactionReceipt(wagmiConfig, { chainId: ARC, hash: h });
    say(`${r.symbol}: Hyperlane fee ${Number(formatEther(fee)).toFixed(3)} USDC, delivers in minutes`);
  });
  const depositAll = () => runAll("into Elysium", (rows ?? []).filter((r) => r.hyMine > 0n && r.elySupply === 0n), async (r) => {
    await ensureChain(HY);
    const gateway = await readContract(wagmiConfig, { chainId: HY, address: E.l1GatewayRouter!, abi: L1R, functionName: "getGateway", args: [r.hyR] });
    const al = await readContract(wagmiConfig, { chainId: HY, address: r.hyR, abi: erc20Abi, functionName: "allowance", args: [address!, gateway] });
    if (al < r.hyMine) { const a = await write({ chainId: HY, account: address!, address: r.hyR, abi: erc20Abi, functionName: "approve", args: [gateway, maxUint256] }); await waitForTransactionReceipt(wagmiConfig, { chainId: HY, hash: a }); }
    const outbound = await readContract(wagmiConfig, { chainId: HY, address: gateway, abi: L1G, functionName: "getOutboundCalldata", args: [r.hyR, address!, address!, r.hyMine, "0x"] });
    const baseFee = (await pub(HY).getBlock()).baseFeePerGas ?? (await pub(HY).getGasPrice());
    const subFee = (await readContract(wagmiConfig, { chainId: HY, address: E.inbox!, abi: INBOX, functionName: "calculateRetryableSubmissionFee", args: [BigInt((outbound.length - 2) / 2), baseFee] })) * 3n + 1n;
    // the first deposit of a token deploys its Elysium copy: room for it; the unused part is refunded on Elysium
    // the retryable must auto-redeem as soon as Elysium reads it (~10-20 s): 2x Elysium's gas price; the first deposit
    // deploys each Elysium copy (1.5M gas)
    const maxGas = 1_500_000n, gasPriceBid = (await pub(ELY).getGasPrice()) * 2n;
    const h = await write({ chainId: HY, account: address!, address: E.l1GatewayRouter!, abi: L1R, functionName: "outboundTransferCustomRefund", args: [r.hyR, address!, address!, r.hyMine, maxGas, gasPriceBid, encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [subFee, "0x"])], value: subFee + maxGas * gasPriceBid });
    await waitForTransactionReceipt(wagmiConfig, { chainId: HY, hash: h });
  });

  if (!address) return null;
  const rs = rows ?? [];
  const n = (f: (r: Row) => boolean) => rs.filter(f).length;
  const ready = !!infra?.hub && !!infra?.memberCt;
  const btn = (label: string, f: () => void, count: number) => (
    <button type="button" className="btn-primary btn-sm disabled:opacity-40" disabled={!!busy || !ready || count === 0} onClick={f}>{busy === label ? "Sending…" : `${label} (${count})`}</button>
  );
  return (
    <div className="glass space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <b>Uni stocks: the first {ELYSIUM_FIRST_STOCKS.length}</b>
        <button type="button" className="btn-ghost btn-sm" onClick={() => void refresh()}>Refresh</button>
      </div>
      {!ready && <p className="hint">First run steps 1a-1c above (big blocks, the hub and UniWarpMember on HyperEVM) with any stock picked.</p>}
      <div className="flex flex-wrap gap-2">
        {btn("member", () => void deployMembers(), n((r) => !r.member))}
        {btn("route", () => void deployRoutes(), n((r) => r.member && !r.arcRoute))}
        {btn("Arc → HyperEVM", () => void dustOut(), n((r) => r.arcRoute && r.hySupply === 0n && r.held >= DUST))}
        {btn("into Elysium", () => void depositAll(), n((r) => r.hyMine > 0n && r.elySupply === 0n))}
      </div>
      <ol className="space-y-1 text-[12px]">
        {rs.map((r) => (
          <li key={r.token} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-white/[0.02] px-2 py-1">
            <span className="font-semibold">{r.symbol}</span>
            <span className="text-mut">
              member {r.member ? "✓" : "-"} · route {r.arcRoute ? "✓" : "-"} · HyperEVM {r.hySupply > 0n ? "✓" : "-"} · Elysium {r.elySupply > 0n ? "✓" : "-"}
              {r.arcRoute && r.hySupply === 0n && r.held < DUST ? " · buy a little first (you hold none)" : ""}
            </span>
          </li>
        ))}
      </ol>
      <p className="hint">The dust move needs a few raw units of each stock in this wallet (buy the smallest amount on /stocks first). Each Arc route ≈0.1 USDC; each HyperEVM member and deposit is paid in HYPE.</p>
      {log.length > 0 && <pre className="max-h-40 overflow-auto rounded-lg bg-black/30 p-2 text-[11px] text-mut">{log.join("\n")}</pre>}
    </div>
  );
}
