"use client";
// A Starknet market for an Arc token (UniOracleExtension: trades at Arc's own price, pushed by the keeper), set up from
// YOUR OWN WALLETS: no STRK or inventory goes to a platform account. Your Starknet account is the market's owner and
// treasury and gets its fees; the keeper's pusher and guardian are the only other roles. Steps (lib/multichain/ownerMarket.ts):
//   0. the token's Starknet copy exists (STARKPad's Mirror tab, also from your wallets);
//   1. declare the extension class (once per network, ≈66-88 STRK);
//   2. deploy the market PAUSED;
//   3. token inventory: your Arc wallet moves tokens straight to the market over the token's route;
//   4. STRK inventory: your Starknet wallet sends STRK;
//   5. open path A (the Ekubo pool routers/AVNU reach);
//   6. the keeper pushes Arc's state (its own pusher account; the one thing your wallets don't do), then you unpause.
// Progress is kept in this browser. The market stays out of every public list until it is registered after dust trades.
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { erc20Abi, formatUnits, getAddress, pad, parseAbi, parseUnits, type Address, type Hex } from "viem";
import { readContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { hash } from "starknet";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { ConnectWallet } from "@/components/ConnectWallet";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { declareStarknet } from "@/lib/client/communityWallets";
import { sendStarknet, snCall } from "@/lib/client/multichainStarknet";
import { ensureChain } from "@/lib/client/exec";
import { STARKNET_WARP } from "@/lib/multichain/starknet";
import { deployCalls, openCalls, ownerLimits, ownerMarketAddress, strkInventoryCalls, unpauseCalls, type OwnerMarketPlan } from "@/lib/multichain/ownerMarket";
import { hexFelt } from "@/lib/starknet/encode";
import { ORACLE_EXT_CLASS_HASH, ORACLE_EXT_COMPILED_CLASS_HASH } from "@/lib/generated/oracleExt";

const ARC = 5042;
const TEST: Address = "0xeefCE28b0629f02E5289eD96C1fBA4D3fDB46D62";
const W = STARKNET_WARP.mainnet;
const WARP = parseAbi(["function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) payable returns (bytes32)", "function quoteGasPayment(uint32 destination) view returns (uint256)"]);
interface Facts { tokenUsd: number; arcSideBps: number; strkUsd: number; mirror: { copy: string; arcRouter: string; symbol: string; decimals: number } | null }
interface Progress { token?: string; salt?: string; plan?: { pusher: string; guardian: string; maxFillUsd: number; windowUsd: number; buyBps: number; sellBps: number; creatorShareBps: number; tokenUsd: number; strkUsd: number }; ext?: string; deployTx?: string; tokTx?: string; strkTx?: string; openTx?: string; unpauseTx?: string }
const KEY = "unipad:starknet-market:owner:v1";
const load = (): Progress => { try { return JSON.parse(localStorage.getItem(KEY) ?? "{}"); } catch { return {}; } };
const rpcClassKnown = async (h: string) => {
  const r = await fetch(withBase("/api/starknet/rpc"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "starknet_getClass", params: { block_id: "latest", class_hash: h } }) });
  return !(await r.json()).error;
};

export default function OwnerStarknetMarketPage() {
  const { address: evm } = useAccount();
  const { conn, address: sn } = useStarknetWallet();
  const [p, setP] = useState<Progress>({});
  const [token, setToken] = useState<string>(TEST);
  const [facts, setFacts] = useState<Facts | null | undefined>(undefined);
  const [factsErr, setFactsErr] = useState("");
  const [declared, setDeclared] = useState<boolean | null>(null);
  const [pushedAt, setPushedAt] = useState<number | null>(null);
  const [form, setForm] = useState({ pusher: process.env.NEXT_PUBLIC_STARKNET_KEEPER_PUSHER ?? "", guardian: process.env.NEXT_PUBLIC_STARKNET_KEEPER_GUARDIAN ?? "", maxFillUsd: "10", windowUsd: "50", buyBps: "0", sellBps: "0", creatorShareBps: "5000", tokInv: "50", strkInv: "50" });
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => { const x = load(); setP(x); if (x.token) setToken(x.token); }, []);
  const save = (x: Progress) => setP((cur) => { const n = { ...cur, ...x }; try { localStorage.setItem(KEY, JSON.stringify(n)); } catch { /* private mode */ } return n; });
  useEffect(() => {
    setFacts(undefined); setFactsErr("");
    if (!/^0x[0-9a-fA-F]{40}$/.test(token)) { setFacts(null); return; }
    fetch(withBase(`/api/multichain/starknet/owner-market?token=${token}`)).then(async (r) => { const j = await r.json(); if (!r.ok) { setFactsErr(j.error ?? "unread"); setFacts(null); } else setFacts(j); }).catch(() => setFacts(null));
  }, [token]);
  useEffect(() => { rpcClassKnown(ORACLE_EXT_CLASS_HASH).then(setDeclared).catch(() => setDeclared(null)); }, [busy]);
  useEffect(() => {
    if (!p.ext) return;
    const read = () => snCall("mainnet", p.ext!, "home").then((r) => setPushedAt(Number(BigInt(r[5])))).catch(() => setPushedAt(null));
    read();
    const id = setInterval(read, 10_000);
    return () => clearInterval(id);
  }, [p.ext]);

  // the plan, fixed once the market is deployed (its address depends on every word of it)
  const plan: OwnerMarketPlan | null = useMemo(() => {
    const q = p.plan;
    const m = facts?.mirror;
    if (!sn || !m) return null;
    const src = q ?? { pusher: form.pusher, guardian: form.guardian, maxFillUsd: Number(form.maxFillUsd), windowUsd: Number(form.windowUsd), buyBps: Number(form.buyBps), sellBps: Number(form.sellBps), creatorShareBps: Number(form.creatorShareBps), tokenUsd: facts!.tokenUsd, strkUsd: facts!.strkUsd };
    try {
      return {
        net: W, classHash: ORACLE_EXT_CLASS_HASH, copy: m.copy, owner: sn, pusher: src.pusher, guardian: src.guardian,
        limits: ownerLimits({ maxFillUsd: src.maxFillUsd, windowUsd: src.windowUsd, tokenUsd: src.tokenUsd, strkUsd: src.strkUsd }),
        fee: { buyBps: src.buyBps, sellBps: src.sellBps, creatorShareBps: src.creatorShareBps },
        salt: p.salt ?? hexFelt(BigInt(hash.computePoseidonHash(hexFelt(BigInt(sn)), hexFelt(BigInt(token)))) % (1n << 250n)),
      };
    } catch { return null; }
  }, [p.plan, p.salt, facts, sn, form, token]);

  async function run(label: string, f: () => Promise<void>) {
    setErr(""); setBusy(label);
    try { await f(); } catch (e) { setErr(String((e as Error).message ?? e).slice(0, 300)); } finally { setBusy(""); }
  }
  const declare = () => run("declare", async () => {
    if (!conn) throw new Error("Connect your Starknet wallet.");
    const cls = await (await fetch(withBase("/starknet-market/UniOracleExtension.contract_class.json"))).json();
    await declareStarknet(conn, cls, ORACLE_EXT_COMPILED_CLASS_HASH);
    for (let i = 0; i < 60 && !(await rpcClassKnown(ORACLE_EXT_CLASS_HASH)); i++) await new Promise((r) => setTimeout(r, 3000));
  });
  const deploy = () => run("deploy", async () => {
    if (!conn || !plan || !facts) throw new Error("Connect your Starknet wallet and fill in the keeper's accounts.");
    const calls = deployCalls(plan);
    const tx = await sendStarknet(conn, calls);
    save({ token, salt: plan.salt, ext: ownerMarketAddress(plan), deployTx: tx,
      plan: { pusher: plan.pusher, guardian: plan.guardian, maxFillUsd: Number(form.maxFillUsd), windowUsd: Number(form.windowUsd), buyBps: plan.fee.buyBps, sellBps: plan.fee.sellBps, creatorShareBps: plan.fee.creatorShareBps, tokenUsd: facts.tokenUsd, strkUsd: facts.strkUsd } });
  });
  const tokens = () => run("tokens", async () => {
    const m = facts?.mirror;
    if (!evm || !m || !p.ext) throw new Error("Connect your Arc wallet.");
    const amount = parseUnits((Number(form.tokInv) / facts!.tokenUsd).toFixed(Math.min(m.decimals, 6)), m.decimals);
    await ensureChain(ARC);
    const router = getAddress(m.arcRouter);
    const t = getAddress(token);
    const allowance = await readContract(wagmiConfig, { chainId: ARC, address: t, abi: erc20Abi, functionName: "allowance", args: [evm, router] });
    if (allowance < amount) {
      const h = await writeContract(wagmiConfig, { chainId: ARC, account: evm, address: t, abi: erc20Abi, functionName: "approve", args: [router, amount] } as never); // wagmi's per-chain typing (Arc is configured at runtime)
      await waitForTransactionReceipt(wagmiConfig, { chainId: ARC, hash: h });
    }
    const fee = await readContract(wagmiConfig, { chainId: ARC, address: router, abi: WARP, functionName: "quoteGasPayment", args: [W.domain] });
    const h = await writeContract(wagmiConfig, { chainId: ARC, account: evm, address: router, abi: WARP, functionName: "transferRemote", args: [W.domain, pad(p.ext as Hex, { size: 32 }), amount], value: fee + fee / 10n } as never);
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: ARC, hash: h });
    if (rc.status !== "success") throw new Error("The Arc transfer failed.");
    save({ tokTx: h });
  });
  const strk = () => run("strk", async () => {
    if (!conn || !p.ext || !facts) throw new Error("Connect your Starknet wallet.");
    const amount = parseUnits((Number(form.strkInv) / facts.strkUsd).toFixed(6), 18);
    save({ strkTx: await sendStarknet(conn, strkInventoryCalls(W, p.ext, amount)) });
  });
  const open = () => run("open", async () => {
    if (!conn || !p.ext || !facts || !p.plan) throw new Error("Connect your Starknet wallet.");
    save({ openTx: await sendStarknet(conn, openCalls(p.ext, facts.arcSideBps, { buyBps: p.plan.buyBps, sellBps: p.plan.sellBps, creatorShareBps: p.plan.creatorShareBps })) });
  });
  const unpause = () => run("unpause", async () => {
    if (!conn || !p.ext) throw new Error("Connect your Starknet wallet.");
    save({ unpauseTx: await sendStarknet(conn, unpauseCalls(p.ext)) });
  });

  const fresh = pushedAt !== null && pushedAt > 0 && Date.now() / 1000 - pushedAt < 120;
  const f = (k: keyof typeof form, label: string, mono = false) => (
    <label className="flex items-center gap-2 text-[12px]"><span className="w-40 shrink-0 text-mut">{label}</span>
      <input className={`input min-w-0 flex-1 py-1 ${mono ? "font-mono text-[11px]" : ""}`} value={form[k]} disabled={!!p.ext && !["tokInv", "strkInv"].includes(k)} onChange={(e) => setForm((x) => ({ ...x, [k]: e.target.value }))} /></label>
  );
  const Step = ({ n, title, done, children }: { n: number; title: string; done: boolean; children?: React.ReactNode }) => (
    <div className="glass space-y-2 p-4">
      <div className="flex items-center justify-between"><b>{n}. {title}</b><span className={done ? "text-up" : "text-mut"}>{done ? "done ✓" : ""}</span></div>
      {!done && children}
    </div>
  );
  const btn = (key: string, label: string, onClick: () => void, disabled: boolean) => (
    <button type="button" className="btn-primary btn-sm" disabled={!!busy || disabled} onClick={onClick}>{busy === key ? "Confirm in your wallet…" : label}</button>
  );
  const m = facts?.mirror;
  return (
    <main className="mx-auto max-w-xl space-y-3 px-4 py-8">
      <h1 className="font-display text-xl font-bold">Starknet market for an Arc token</h1>
      <p className="text-sm text-mut">Trades at Arc&apos;s own price (the keeper pushes it). Every step is signed by your own wallets; your Starknet account owns the market, holds its inventory and gets its fees.</p>
      <div className="flex flex-wrap gap-2"><StarknetConnect compact /><ConnectWallet /></div>
      <label className="flex items-center gap-2 text-[12px]"><span className="w-40 shrink-0 text-mut">Arc token</span>
        <input className="input min-w-0 flex-1 py-1 font-mono text-[11px]" value={token} disabled={!!p.ext} onChange={(e) => setToken(e.target.value.trim())} /></label>
      {facts === undefined ? <p className="text-sm text-mut">Reading the token on Arc…</p> : !facts ? <p role="alert" className="text-sm text-warn">{factsErr || "Couldn't read the token."}</p> : (
        <p className="text-[12px] text-mut">Arc price ${facts.tokenUsd.toPrecision(4)} · Arc fee {(facts.arcSideBps / 100).toFixed(2)}% · STRK ${facts.strkUsd.toPrecision(3)}</p>
      )}

      <Step n={0} title="The token's Starknet copy" done={!!m}>
        {facts && <Link className="btn-ghost btn-sm inline-block" href={`/starknet?mirror=${token}#mirror`}>Create it on STARKPad (your wallets)</Link>}
      </Step>
      <Step n={1} title="Declare the market class (once, ≈66-88 STRK)" done={declared === true}>
        {btn("declare", "Declare", () => void declare(), !conn || declared !== false)}
      </Step>
      <Step n={2} title="Deploy the market (paused)" done={!!p.ext}>
        {f("pusher", "Keeper pusher (Starknet)", true)}
        {f("guardian", "Keeper guardian (Starknet)", true)}
        {f("maxFillUsd", "Max fill ($)")}
        {f("windowUsd", "Max out per hour ($)")}
        {f("buyBps", "Extra buy fee (bps)")}
        {f("sellBps", "Extra sell fee (bps)")}
        {f("creatorShareBps", "Your share of it (bps)")}
        {btn("deploy", "Deploy", () => void deploy(), !conn || !declared || !plan)}
        {!plan && m && sn && <p className="text-[11px] text-warn">Fill in both keeper accounts and the limits.</p>}
      </Step>
      <Step n={3} title="Token inventory (your Arc wallet → the market)" done={!!p.tokTx}>
        {f("tokInv", "Worth ($)")}
        {btn("tokens", m ? `Send ≈${(Number(form.tokInv) / (facts?.tokenUsd || 1)).toLocaleString("en-US", { maximumFractionDigits: 2 })} ${m.symbol}` : "Send", () => void tokens(), !evm || !p.ext || !m)}
        <p className="text-[11px] text-mut">Arrives on Starknet in about a minute (Hyperlane); Arc gas + ≈0.19 USDC relay.</p>
      </Step>
      <Step n={4} title="STRK inventory (your Starknet wallet → the market)" done={!!p.strkTx}>
        {f("strkInv", "Worth ($)")}
        {btn("strk", `Send ≈${(Number(form.strkInv) / (facts?.strkUsd || 1)).toFixed(1)} STRK`, () => void strk(), !conn || !p.ext)}
      </Step>
      <Step n={5} title="Open path A (routers and AVNU)" done={!!p.openTx}>
        {btn("open", "Open", () => void open(), !conn || !p.ext || !p.tokTx || !p.strkTx)}
      </Step>
      <Step n={6} title="Keeper's first push, then unpause" done={!!p.unpauseTx}>
        <p className="text-[12px] text-mut">The keeper pushes Arc&apos;s state from its pusher account. {pushedAt === null ? "" : pushedAt === 0 ? "No push yet." : `Last push ${Math.round(Date.now() / 1000 - pushedAt)} s ago.`}</p>
        {btn("unpause", "Unpause (trading opens)", () => void unpause(), !conn || !p.ext || !p.openTx || !fresh)}
      </Step>
      {err && <p role="alert" className="text-sm text-warn">{err}</p>}
      {p.ext && (
        <div className="glass space-y-1 p-4 font-mono text-[11px]">
          <div>Market: {p.ext}</div>
          {m && <div>Copy: {m.copy}</div>}
          <p className="pt-1 font-sans text-[12px] text-mut">Send the market address to Claude: the keeper adds it, then it is registered after the dust trades pass.</p>
        </div>
      )}
    </main>
  );
}
