"use client";
// /stocks: a Uni stock holder moves it to Elysium (owner 2026-11-05: "go ahead and build the move to elysium"), over the
// route the owner set up on /owner/elysium (components/owner/ElysiumStocksBulk.tsx: the same addresses, deployer =
// the platform owner):
//   1. Arc -> HyperEVM: the stock locks in its Arc router and the same amount arrives on HyperEVM (Hyperlane, minutes;
//      the fee is paid in Arc USDC);
//   2. HyperEVM -> Elysium: Elysium's own bridge (a retryable, minutes; paid in HYPE on HyperEVM).
// Coming back out of Elysium waits its challenge period (read live, components/bridge/ElysiumExitWait.tsx). Redeeming for the real share stays on Arc. Shown
// only for a stock whose route is live on both chains; every step is read back from them, so a half-done move resumes.
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { encodeAbiParameters, erc20Abi, formatEther, formatUnits, getAddress, maxUint256, parseAbi, parseUnits, type Address, type Hex } from "viem";
import { getPublicClient, readContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import { toBytes32, HYPEREVM_DOMAIN, PLATFORM_OWNER } from "@/lib/multichain/core";
import { ELYSIUM } from "@/lib/multichain/elysium";
import { ElysiumExitWait } from "@/components/bridge/ElysiumExitWait";
import { routeFor } from "@/components/owner/ElysiumStocksBulk";
import { useToast } from "@/components/Toast";
import type { MirrorStock } from "@/lib/mirrors";

const ARC = 5042;
const HY = HYPEREVM_DOMAIN;
const E = ELYSIUM.mainnet;
const ELY = E.chainId!;
const WARP = parseAbi(["function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) payable returns (bytes32)", "function quoteGasPayment(uint32 destination) view returns (uint256)"]);
const L1R = parseAbi(["function getGateway(address) view returns (address)", "function calculateL2TokenAddress(address) view returns (address)", "function outboundTransferCustomRefund(address token, address refundTo, address to, uint256 amount, uint256 maxGas, uint256 gasPriceBid, bytes data) payable returns (bytes)"]);
const L1G = parseAbi(["function getOutboundCalldata(address token, address from, address to, uint256 amount, bytes data) view returns (bytes)"]);
const INBOX = parseAbi(["function calculateRetryableSubmissionFee(uint256 dataLength, uint256 baseFee) view returns (uint256)"]);
const pub = (chainId: number) => getPublicClient(wagmiConfig, { chainId: chainId as never })!;
const write = (a: Record<string, unknown>) => writeContract(wagmiConfig, a as never) as Promise<Hex>;
const hasCode = async (chainId: number, a: Address) => ((await pub(chainId).getCode({ address: a }).catch(() => "0x")) ?? "0x") !== "0x";
const bal = (chainId: number, t: Address, who: Address) => readContract(wagmiConfig, { chainId: chainId as never, address: t, abi: erc20Abi, functionName: "balanceOf", args: [who] }).catch(() => null);

interface State { arcR: Address; hyR: Address; l2: Address | null; onArc: bigint | null; onHyper: bigint | null; onEly: bigint | null; hype: bigint | null; fee: bigint | null }

export function MoveToElysium({ stock }: { stock: MirrorStock }) {
  const { address } = useAccount();
  const toast = useToast();
  const [st, setSt] = useState<State | null>(null);
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState("");
  const dec = stock.decimals;
  const token = getAddress(stock.token);

  const refresh = useCallback(async () => {
    if (!E.chainId || !E.l1GatewayRouter) return setSt(null);
    // the route's address hashes the token's on-chain name/symbol/decimals: read them exactly as the owner's bulk panel does
    const [name, symbol, decimals] = await Promise.all(["name", "symbol", "decimals"].map((f) => readContract(wagmiConfig, { chainId: ARC, address: token, abi: erc20Abi, functionName: f as "name" }).catch(() => null)));
    if (name == null || symbol == null || decimals == null) return setSt(null);
    const r = routeFor(token, { name: String(name), symbol: String(symbol), decimals: Number(decimals) }, getAddress(PLATFORM_OWNER));
    // only a route the owner has turned on, on both chains
    const [arcLive, hyLive] = await Promise.all([hasCode(ARC, r.arcR), hasCode(HY, r.hyR)]);
    if (!arcLive || !hyLive) return setSt(null);
    const l2 = await readContract(wagmiConfig, { chainId: HY, address: E.l1GatewayRouter, abi: L1R, functionName: "calculateL2TokenAddress", args: [r.hyR] }).catch(() => null);
    const me = address ? getAddress(address) : null;
    const [onArc, onHyper, onEly, hype, fee] = await Promise.all([
      me ? bal(ARC, token, me) : null,
      me ? bal(HY, r.hyR, me) : null,
      me && l2 && (await hasCode(ELY, l2)) ? bal(ELY, l2, me) : 0n,
      me ? pub(HY).getBalance({ address: me }).catch(() => null) : null,
      readContract(wagmiConfig, { chainId: ARC, address: r.arcR, abi: WARP, functionName: "quoteGasPayment", args: [HY] }).catch(() => null),
    ]);
    setSt({ arcR: r.arcR, hyR: r.hyR, l2, onArc, onHyper, onEly, hype, fee });
  }, [token, address]);
  // every 15 s; every 4 s for 5 minutes after a send, so an arrival shows the moment it lands
  const [fastUntil, setFastUntil] = useState(0);
  useEffect(() => {
    void refresh();
    const ms = Date.now() < fastUntil ? 4_000 : 15_000;
    const id = setInterval(() => void refresh(), ms);
    const back = fastUntil > Date.now() ? setTimeout(() => setFastUntil(0), fastUntil - Date.now()) : null;
    return () => { clearInterval(id); if (back) clearTimeout(back); };
  }, [refresh, fastUntil]);

  if (!st) return null;
  const sym = stock.mirrorSymbol;
  const fmt = (x: bigint | null) => (x == null ? "-" : Number(formatUnits(x, dec)).toLocaleString(undefined, { maximumFractionDigits: 6 }));

  async function run(label: string, f: () => Promise<void>) {
    setBusy(label);
    try { await f(); } catch (e) {
      const m = String((e as Error)?.message ?? e);
      if (!/reject|denied|cancel/i.test(m)) toast({ kind: "err", text: m.slice(0, 240) });
    } finally { setBusy(""); void refresh(); }
  }

  const toHyper = () => run("hyper", async () => {
    let amt: bigint;
    try { amt = parseUnits(amount.trim() || "0", dec); } catch { throw new Error("Enter an amount."); }
    if (amt <= 0n) throw new Error("Enter an amount.");
    if (st.onArc != null && amt > st.onArc) throw new Error(`You have ${fmt(st.onArc)} ${sym} on Arc.`);
    await ensureChain(ARC);
    const me = getAddress(address!);
    const al = await readContract(wagmiConfig, { chainId: ARC, address: token, abi: erc20Abi, functionName: "allowance", args: [me, st.arcR] });
    if (al < amt) { const a = await write({ chainId: ARC, account: me, address: token, abi: erc20Abi, functionName: "approve", args: [st.arcR, maxUint256] }); await waitForTransactionReceipt(wagmiConfig, { chainId: ARC, hash: a }); }
    const fee = await readContract(wagmiConfig, { chainId: ARC, address: st.arcR, abi: WARP, functionName: "quoteGasPayment", args: [HY] });
    const h = await write({ chainId: ARC, account: me, address: st.arcR, abi: WARP, functionName: "transferRemote", args: [HY, toBytes32(me), amt], value: fee });
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: ARC, hash: h });
    if (rc.status !== "success") throw new Error(`Reverted: ${h}`);
    toast({ kind: "ok", text: `Sent: your ${sym} arrives on HyperEVM in a few minutes. Then press "Into Elysium".` });
    setFastUntil(Date.now() + 5 * 60_000);
    setAmount("");
  });

  const toElysium = () => run("ely", async () => {
    const have = st.onHyper ?? 0n;
    if (have <= 0n) throw new Error(`Nothing on HyperEVM yet: wait for the first step to arrive.`);
    await ensureChain(HY);
    const me = getAddress(address!);
    const gateway = await readContract(wagmiConfig, { chainId: HY, address: E.l1GatewayRouter!, abi: L1R, functionName: "getGateway", args: [st.hyR] });
    const al = await readContract(wagmiConfig, { chainId: HY, address: st.hyR, abi: erc20Abi, functionName: "allowance", args: [me, gateway] });
    if (al < have) { const a = await write({ chainId: HY, account: me, address: st.hyR, abi: erc20Abi, functionName: "approve", args: [gateway, maxUint256] }); await waitForTransactionReceipt(wagmiConfig, { chainId: HY, hash: a }); }
    const outbound = await readContract(wagmiConfig, { chainId: HY, address: gateway, abi: L1G, functionName: "getOutboundCalldata", args: [st.hyR, me, me, have, "0x"] });
    const baseFee = (await pub(HY).getBlock()).baseFeePerGas ?? (await pub(HY).getGasPrice());
    const subFee = (await readContract(wagmiConfig, { chainId: HY, address: E.inbox!, abi: INBOX, functionName: "calculateRetryableSubmissionFee", args: [BigInt((outbound.length - 2) / 2), baseFee] })) * 3n + 1n;
    // room for the Elysium copy's first deploy; what's unused is refunded to you on Elysium
    // fast and hands-free: the retryable must auto-redeem the moment Elysium reads it (it reads HyperEVM's inbox every
    // ~10-20 s, measured 2026-11-06). Bid 2x Elysium's gas price (it sits at its 0.1 gwei floor: ~0.0003 HYPE more) so a
    // small rise never strands it for a manual redeem; the first deposit deploys the Elysium copy (1.5M gas), later ones
    // only mint (400k). The unused part is refunded to you on Elysium.
    const deployed = !!st.l2 && (await hasCode(ELY, st.l2));
    const maxGas = deployed ? 400_000n : 1_500_000n, gasPriceBid = (await pub(ELY).getGasPrice()) * 2n;
    const value = subFee + maxGas * gasPriceBid;
    if (st.hype != null && st.hype < value) throw new Error(`Needs about ${Number(formatEther(value)).toFixed(5)} HYPE on HyperEVM for Elysium's bridge fee; you have ${Number(formatEther(st.hype)).toFixed(5)}.`);
    const h = await write({ chainId: HY, account: me, address: E.l1GatewayRouter!, abi: L1R, functionName: "outboundTransferCustomRefund", args: [st.hyR, me, me, have, maxGas, gasPriceBid, encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [subFee, "0x"])], value });
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: HY, hash: h });
    if (rc.status !== "success") throw new Error(`Reverted: ${h}`);
    toast({ kind: "ok", text: `Deposited: your ${sym} arrives on Elysium in under a minute.` });
    setFastUntil(Date.now() + 5 * 60_000);
  });

  return (
    <div className="card space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-display text-[15px] font-bold">Move {sym} to Elysium</h3>
        <span className="text-[11px] text-mut">via HyperEVM</span>
      </div>
      <div className="grid grid-cols-3 gap-2 text-[12px]">
        <div><div className="text-mut">Arc</div><div className="num">{fmt(st.onArc)}</div></div>
        <div><div className="text-mut">HyperEVM</div><div className="num">{fmt(st.onHyper)}</div></div>
        <div><div className="text-mut">Elysium</div><div className="num">{fmt(st.onEly)}</div></div>
      </div>
      {address ? (
        <>
          <div className="flex gap-2">
            <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder={`Amount of ${sym}`} aria-label={`Amount of ${sym} to move`} className="input min-w-0 flex-1" />
            {st.onArc != null && st.onArc > 0n && <button type="button" onClick={() => setAmount(formatUnits(st.onArc!, dec))} className="btn-ghost btn-sm">Max</button>}
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" disabled={!!busy} onClick={() => void toHyper()} className="btn-primary btn-sm disabled:opacity-40">{busy === "hyper" ? "Sending…" : "1. Arc → HyperEVM"}</button>
            <button type="button" disabled={!!busy || !(st.onHyper && st.onHyper > 0n)} onClick={() => void toElysium()} className="btn-primary btn-sm disabled:opacity-40">{busy === "ely" ? "Sending…" : "2. Into Elysium"}</button>
          </div>
        </>
      ) : <p className="hint">Connect a wallet to move {sym}.</p>}
      <p className="hint">
        Step 1 locks {sym} on Arc and delivers the same amount on HyperEVM in minutes{st.fee != null ? ` (fee ≈ ${Number(formatEther(st.fee)).toFixed(3)} USDC)` : ""}.
        Step 2 sends it into Elysium through Elysium&apos;s own bridge, usually in under a minute, paid in HYPE on HyperEVM{st.hype != null ? ` (you have ${Number(formatEther(st.hype)).toFixed(4)} HYPE)` : ""}.
        Coming back out of Elysium waits <ElysiumExitWait /> (its challenge period). Redeeming {sym} for the real share stays on Arc.
      </p>
    </div>
  );
}
