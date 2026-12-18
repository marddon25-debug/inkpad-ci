"use client";
// Owner: stock the Uni-stocks desk. A real Robinhood Stock Token deposited into UniPad's vault on
// Robinhood Chain is minted 1:1 to the DESK on Arc (Chainlink CCIP via the Base relay, ~40 min): that is
// the inventory the desk sells. USDC sent to the desk on Arc is what it buys back with. Both come from
// this wallet; nothing here can take anything out (the desk's withdraw is a separate owner call).
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { erc20Abi, formatUnits, getAddress, parseUnits, type Address, type PublicClient } from "viem";
import { getPublicClient, readContract, sendTransaction, switchChain, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { encodeFunctionData } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { useChain } from "@/components/ChainProvider";
import { useToast } from "@/components/Toast";
import { MirrorLogo } from "@/components/mirrors/MirrorBits";
import { fmtWei } from "@/lib/format";

type Engine = typeof import("@/lib/mirrorsDeploy");
const USDC_ARC: Address = "0x3600000000000000000000000000000000000000";
const vaultAbi = [
  { type: "function", name: "quoteDeposit", stateMutability: "view", inputs: [{ name: "token", type: "address" }, { name: "amount", type: "uint256" }, { name: "to", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "deposit", stateMutability: "payable", inputs: [{ name: "token", type: "address" }, { name: "amount", type: "uint256" }, { name: "to", type: "address" }], outputs: [{ type: "bytes32" }] },
] as const;
const errText = (e: unknown) => {
  const x = e as { code?: number; shortMessage?: string; details?: string; message?: string };
  return `${x?.code !== undefined ? `[${x.code}] ` : ""}${x?.details || x?.shortMessage || x?.message || String(e)}`.slice(0, 260);
};

export function OwnerMirrorsStock() {
  const { cfg } = useChain();
  const { address } = useAccount();
  const toast = useToast();
  const [eng, setEng] = useState<Engine | null>(null);
  const [sym, setSym] = useState("TSLA");
  const [amt, setAmt] = useState("");
  const [usdc, setUsdc] = useState("");
  const [busy, setBusy] = useState("");
  const [info, setInfo] = useState<{ held: bigint | null; desk: bigint | null; deskUsdc: bigint | null; float: bigint | null } | null>(null);
  const show = cfg.chainId === 5042;

  useEffect(() => { if (show) void import("@/lib/mirrorsDeploy").then(setEng); }, [show]);
  const plan = useMemo(() => eng?.mirrorsPlan() ?? null, [eng]);
  const asset = plan?.assets.find((a) => a.symbol === sym) ?? null;
  const read = useCallback((id: number) => getPublicClient(wagmiConfig, { chainId: id }) as unknown as PublicClient, []);

  const refresh = useCallback(async () => {
    if (!plan || !asset || !eng) return;
    const rh = read(eng.CHAIN.robinhood.id), arc = read(5042), base = read(eng.CHAIN.base.id);
    const [held, desk, deskUsdc, float] = await Promise.all([
      rh.readContract({ address: asset.underlying as Address, abi: erc20Abi, functionName: "balanceOf", args: [eng.OWNER] }).catch(() => null),
      arc.readContract({ address: asset.token, abi: erc20Abi, functionName: "balanceOf", args: [plan.desk.address] }).catch(() => null),
      arc.readContract({ address: USDC_ARC, abi: erc20Abi, functionName: "balanceOf", args: [plan.desk.address] }).catch(() => null),
      base.getBalance({ address: plan.relay.robinhood.address }).catch(() => null),
    ]);
    setInfo({ held, desk, deskUsdc, float });
  }, [plan, asset, eng, read]);
  useEffect(() => { void refresh(); }, [refresh]);

  if (!show || !plan || !eng) return null;
  const isOwner = !!address && getAddress(address) === eng.OWNER;
  const floatOk = (info?.float ?? 0n) > 0n;

  async function deposit() {
    if (!asset || !eng || !plan) return;
    setBusy("deposit");
    try {
      const amount = parseUnits(amt || "0", asset.decimals);
      if (amount <= 0n) throw new Error("Enter an amount.");
      if (info?.held != null && amount > info.held) throw new Error(`This wallet holds ${formatUnits(info.held, asset.decimals)} ${asset.symbol} on Robinhood Chain.`);
      const chainId: number = eng.CHAIN.robinhood.id;
      const vault = plan.vault.robinhood.address;
      await switchChain(wagmiConfig, { chainId });
      const allowance = await readContract(wagmiConfig, { chainId, address: asset.underlying as Address, abi: erc20Abi, functionName: "allowance", args: [eng.OWNER, vault] });
      if (allowance < amount) {
        const h = await writeContract(wagmiConfig, { chainId, address: asset.underlying as Address, abi: erc20Abi, functionName: "approve", args: [vault, amount] });
        await waitForTransactionReceipt(wagmiConfig, { chainId, hash: h });
      }
      const fee = await readContract(wagmiConfig, { chainId, address: vault, abi: vaultAbi, functionName: "quoteDeposit", args: [asset.underlying as Address, amount, plan.desk.address] });
      const h = await sendTransaction(wagmiConfig, { chainId, to: vault, data: encodeFunctionData({ abi: vaultAbi, functionName: "deposit", args: [asset.underlying as Address, amount, plan.desk.address] }), value: (fee * 12n) / 10n });
      const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash: h });
      if (rc.status !== "success") throw new Error(`reverted: ${h}`);
      toast({ kind: "ok", text: `${fmtWei(amount, asset.decimals, asset.symbol)} locked. ${asset.mirrorSymbol} reaches the desk on Arc in about 40 minutes.` });
      setAmt("");
    } catch (e) {
      if (!/reject|denied|cancel/i.test(String((e as Error)?.message))) toast({ kind: "err", text: `Deposit: ${errText(e)}` });
    } finally {
      setBusy("");
      void refresh();
    }
  }

  async function fundUsdc() {
    if (!plan) return;
    setBusy("usdc");
    try {
      const amount = parseUnits(usdc || "0", 6);
      if (amount <= 0n) throw new Error("Enter an amount.");
      const arc: number = 5042;
      await switchChain(wagmiConfig, { chainId: arc });
      const h = await writeContract(wagmiConfig, { chainId: arc, address: USDC_ARC, abi: erc20Abi, functionName: "transfer", args: [plan.desk.address, amount] });
      await waitForTransactionReceipt(wagmiConfig, { chainId: arc, hash: h });
      toast({ kind: "ok", text: `${usdc} USDC sent to the desk.` });
      setUsdc("");
    } catch (e) {
      if (!/reject|denied|cancel/i.test(String((e as Error)?.message))) toast({ kind: "err", text: `USDC: ${errText(e)}` });
    } finally {
      setBusy("");
      void refresh();
    }
  }

  return (
    <div className="glass mb-4 space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-display font-bold">Stock the Uni-stocks desk</h2>
        <span className="text-[12px] text-mut">desk USDC {info?.deskUsdc != null ? formatUnits(info.deskUsdc, 6) : "-"}</span>
      </div>
      <p className="hint">
        The desk sells Uni stocks it holds and buys them back with USDC it holds. Lock a real Robinhood Stock Token in the vault and the same
        amount is minted to the desk on Arc (about 40 minutes: Robinhood → Base → Arc). Buy the real tokens first on <Link href="/stocks/tokens" className="underline">/stocks/tokens</Link> (Robinhood Chain).
      </p>
      {!floatOk && <p className="text-[12px] text-warn">The Base relay has no forward float yet: deposits lock but don&apos;t reach Arc until it&apos;s funded (the last deploy step).</p>}
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-[11px] text-mut">Stock
          <select value={sym} onChange={(e) => setSym(e.target.value)} className="input mt-1 block !w-auto !py-1.5 text-xs">
            {plan.assets.map((a) => <option key={a.symbol} value={a.symbol}>{a.mirrorSymbol}</option>)}
          </select>
        </label>
        {asset && <MirrorLogo a={asset} size={28} />}
        <label className="text-[11px] text-mut">Amount ({asset?.symbol})
          <input value={amt} onChange={(e) => setAmt(e.target.value)} inputMode="decimal" placeholder="0.0" className="input mt-1 block !w-32 !py-1.5 text-xs" />
        </label>
        <button type="button" className="text-[11px] text-mut underline" onClick={() => info?.held != null && asset && setAmt(formatUnits(info.held, asset.decimals))}>
          max {info?.held != null && asset ? formatUnits(info.held, asset.decimals) : "-"}
        </button>
        <button type="button" disabled={!isOwner || !!busy} onClick={() => void deposit()} className="btn-primary btn-sm disabled:opacity-40">
          {busy === "deposit" ? "Depositing…" : "Lock and mint to the desk"}
        </button>
        <span className="text-[11px] text-mut">desk holds {info?.desk != null && asset ? formatUnits(info.desk, asset.decimals) : "-"} {asset?.mirrorSymbol}</span>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-[11px] text-mut">USDC for buybacks
          <input value={usdc} onChange={(e) => setUsdc(e.target.value)} inputMode="decimal" placeholder="0.0" className="input mt-1 block !w-32 !py-1.5 text-xs" />
        </label>
        <button type="button" disabled={!isOwner || !!busy} onClick={() => void fundUsdc()} className="btn-primary btn-sm disabled:opacity-40">
          {busy === "usdc" ? "Sending…" : "Send USDC to the desk"}
        </button>
      </div>
      {!isOwner && <p className="text-[11px] text-warn">Connect 0xa627…4444.</p>}
    </div>
  );
}
