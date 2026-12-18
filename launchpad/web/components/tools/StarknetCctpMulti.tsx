"use client";
// Send USDC from an EVM chain to MANY Starknet addresses with Circle CCTP V2 (no bridge fee; "fast" costs
// Circle's 0-2 bps). Source chain: ONE approval for exactly the total, then one burn per recipient (each
// built and fee-checked by the server: /api/starknet/route { cctpBurn }). Starknet: every attested
// transfer is minted from the connected Starknet wallet, many per transaction. A mint can only ever pay
// the recipient sealed in Circle's attested message (the server checks it: cctpMintCall), so whoever
// submits it cannot redirect anything. Burned transfers are saved in this browser until minted.
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { useAccount } from "wagmi";
import { withBase } from "@/lib/basePath";
import { useToast } from "@/components/Toast";
import { ConnectWallet } from "@/components/ConnectWallet";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { postJson, waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { allowance, approveData, ensureChain, preflight, tokenBalance, waitReceipt, withGasRoom } from "@/lib/client/evmSend";
import { parseBulk } from "@/lib/starknet/bulkSend";
import { CCTP_SOURCE_CHAINS } from "@/lib/generated/cctpChains";
import { shortAddr } from "@/lib/format";

/** Recipients per run: N wallet confirmations on the source chain, so kept modest. */
export const CCTP_MULTI_MAX = 50;
/** Mints per Starknet transaction (each receive_message carries Circle's message + attestation). */
export const CCTP_MINTS_PER_TX = 10;
const STORE = "starkpad:cctp-multi:v1";
/** Circle's DepositForBurn event: a receipt without it burned nothing. */
const DFB_TOPIC = "0x0c8c1cbdc5190613ebd485511d4e2812cfa45eecb79d845893331fedad5130a5";
const NATIVE: Record<string, string> = { pol: "POL", ava: "AVAX", son: "S", mon: "MON", sei: "SEI", xdc: "XDC", hyp: "HYPE", cro: "CRO", pla: "XPL", inj: "INJ" };

type Sent = { domain: number; tx: string; to: string; raw: string; status: "pending" | "ready" | "minted"; got?: string };
type Call = { contract_address: string; entry_point: string; calldata: string[] };

const loadSent = (): Sent[] => {
  try { const v = JSON.parse(localStorage.getItem(STORE) ?? "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
};
const saveSent = (s: Sent[]) => { try { localStorage.setItem(STORE, JSON.stringify(s.filter((x) => x.status !== "minted").slice(-200))); } catch { /* storage full: the list stays on screen */ } };
const usdc = (raw: string | bigint) => (Number(BigInt(raw)) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 6 });

export function StarknetCctpMulti() {
  const toast = useToast();
  const evm = useAccount();
  const { conn } = useStarknetWallet();
  const [chainId, setChainId] = useState<number>(CCTP_SOURCE_CHAINS.find((c) => c.key === "bas")?.id ?? CCTP_SOURCE_CHAINS[0].id);
  const chain = CCTP_SOURCE_CHAINS.find((c) => c.id === chainId)!;
  const [mode, setMode] = useState<"fast" | "standard">("fast");
  const [list, setList] = useState("");
  const [each, setEach] = useState("");
  const [busy, setBusy] = useState("");
  const [sent, setSent] = useState<Sent[]>([]);
  const sentRef = useRef<Sent[]>([]);
  const put = (s: Sent[]) => { sentRef.current = s; setSent(s); saveSent(s); };
  useEffect(() => { put(loadSent()); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const plan = useMemo(() => parseBulk(list, 6, each), [list, each]);
  const tooMany = plan.rows.length > CCTP_MULTI_MAX;
  const ok = !plan.errors.length && plan.rows.length > 0 && !tooMany;

  async function send() {
    if (!ok || busy || !evm.address) return;
    try {
      setBusy("Switching network…");
      const p = await ensureChain(evm.connector as never, { chainId: chain.id, name: chain.name, native: NATIVE[chain.key] ?? "ETH", rpcUrls: [chain.rpc] });
      const have = await tokenBalance(p, chain.usdc, evm.address).catch(() => null);
      if (have !== null && have < plan.total) throw new Error(`Your wallet has ${usdc(have)} USDC on ${chain.name}; this needs ${usdc(plan.total)}. Nothing was sent.`);
      for (let i = 0; i < plan.rows.length; i++) {
        const row = plan.rows[i];
        setBusy(`Burn ${i + 1}/${plan.rows.length}: preparing…`);
        const b = await postJson<{ approval: { token: string; spender: string; amount: string }; tx: { to: string; data: string; value: string }; domain: number }>("/api/starknet/route", { cctpBurn: { chainId: chain.id, amount: String(row.raw), starknet: row.to, mode } });
        if (i === 0) {
          // ONE approval for exactly what this run burns (never unlimited).
          const cur = await allowance(p, b.approval.token, evm.address, b.approval.spender);
          if (cur < plan.total) {
            if (cur > 0n) await waitReceipt(p, String(await p.request({ method: "eth_sendTransaction", params: [await withGasRoom(p, { from: evm.address, to: b.approval.token, data: approveData(b.approval.spender, 0n), value: "0x0" })] })));
            setBusy(`Approve ${usdc(plan.total)} USDC in your wallet`);
            await waitReceipt(p, String(await p.request({ method: "eth_sendTransaction", params: [await withGasRoom(p, { from: evm.address, to: b.approval.token, data: approveData(b.approval.spender, plan.total), value: "0x0" })] })));
          }
        }
        const btx = { from: evm.address, to: b.tx.to, data: b.tx.data, value: "0x0" };
        await preflight(p, btx, "The Circle burn");
        setBusy(`Burn ${i + 1}/${plan.rows.length}: confirm in your wallet`);
        const h = String(await p.request({ method: "eth_sendTransaction", params: [await withGasRoom(p, btx)] }));
        const rec: Sent = { domain: b.domain, tx: h, to: row.to, raw: String(row.raw), status: "pending" };
        put([...sentRef.current, rec]); // saved before the receipt: finishable whatever happens next
        setBusy(`Burn ${i + 1}/${plan.rows.length}: confirming…`);
        const rc = await waitReceipt(p, h);
        if (!rc.logs.some((g) => g.topics[0]?.toLowerCase() === DFB_TOPIC)) {
          put(sentRef.current.filter((x) => x.tx !== h));
          throw new Error(`burn ${i + 1} wasn't burned (no Circle event in the receipt) - that USDC is still in your wallet`);
        }
      }
      toast({ kind: "ok", text: `${plan.rows.length} transfer${plan.rows.length > 1 ? "s" : ""} sent to Circle. Mint them on Starknet below once attested.` });
      setList("");
    } catch (e) {
      toast({ kind: "err", text: walletError(e) });
    } finally {
      setBusy("");
    }
  }

  // Attestation status of the transfers still waiting (a few per round, so the route's rate limit holds).
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      const wait = sentRef.current.filter((x) => x.status !== "minted").slice(0, 12);
      for (const x of wait) {
        if (stop) return;
        const st = await fetch(withBase(`/api/starknet/route?cctpStatus=${x.tx}&domain=${x.domain}&starknet=${x.to}`)).then((r) => r.json()).catch(() => null) as { status?: string; amount?: string } | null;
        if (st?.status === "ready" || st?.status === "minted") {
          put(sentRef.current.map((y) => (y.tx === x.tx ? { ...y, status: st.status as Sent["status"], got: st.amount } : y)));
        }
      }
    };
    void tick();
    const t = setInterval(() => { if (!document.hidden) void tick(); }, 15_000);
    return () => { stop = true; clearInterval(t); };
  }, [sent.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const ready = sent.filter((x) => x.status === "ready");
  async function mintReady() {
    if (!conn || !ready.length || busy) return;
    try {
      // Fresh, server-checked mint calls (recipient + not minted yet), many per transaction.
      const calls: { tx: string; call: Call }[] = [];
      for (const x of ready) {
        const st = await fetch(withBase(`/api/starknet/route?cctpStatus=${x.tx}&domain=${x.domain}&starknet=${x.to}`)).then((r) => r.json()) as { status?: string; calls?: Call[] };
        if (st.status === "ready" && st.calls?.length === 1) calls.push({ tx: x.tx, call: st.calls[0] });
        else if (st.status === "minted") put(sentRef.current.map((y) => (y.tx === x.tx ? { ...y, status: "minted" } : y)));
      }
      for (let i = 0; i < calls.length; i += CCTP_MINTS_PER_TX) {
        const part = calls.slice(i, i + CCTP_MINTS_PER_TX);
        setBusy(`Mint ${Math.floor(i / CCTP_MINTS_PER_TX) + 1}/${Math.ceil(calls.length / CCTP_MINTS_PER_TX)}: confirm in your Starknet wallet`);
        const h = await executeStarknet(conn, part.map((c) => c.call));
        setBusy("Minting…");
        const w = await waitStarknetTx(h);
        if (w.state === "reverted") throw new Error(`a mint reverted on Starknet (${(w.reason ?? "").slice(0, 120)}) - the transfers are safe, mint again`);
        const done = new Set(part.map((c) => c.tx));
        put(sentRef.current.map((y) => (done.has(y.tx) ? { ...y, status: "minted" } : y)));
      }
      if (calls.length) toast({ kind: "ok", text: `Minted ${calls.length} transfer${calls.length > 1 ? "s" : ""} on Starknet` });
    } catch (e) {
      toast({ kind: "err", text: walletError(e) });
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="space-y-3" data-cctp-multi>
      <p className="text-xs text-mut">USDC from another chain to many Starknet addresses with Circle CCTP: burned on {chain.name}, minted as native USDC on Starknet. No bridge fee{mode === "fast" ? " (fast: Circle's 0-2 bps, taken from each transfer)" : " (standard: ~15-20 min)"}. One approval for the exact total, then one confirmation per recipient (up to {CCTP_MULTI_MAX}).</p>
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs text-mut" htmlFor="cctp-multi-chain">From</label>
        <select id="cctp-multi-chain" value={chainId} onChange={(e) => setChainId(Number(e.target.value))} className="rounded-lg border border-white/[0.1] bg-transparent px-2 py-1.5 text-sm">
          {CCTP_SOURCE_CHAINS.map((c) => <option key={c.id} value={c.id} className="bg-[#0c0c4f]">{c.name}</option>)}
        </select>
        <div className="ms-auto flex gap-1 rounded-lg border border-white/[0.08] p-0.5 text-xs font-semibold" role="radiogroup" aria-label="Speed">
          {(["fast", "standard"] as const).map((m) => (
            <button key={m} type="button" role="radio" aria-checked={mode === m} onClick={() => setMode(m)} className={clsx("rounded-md px-2.5 py-1", mode === m ? "bg-acc/15 text-acc" : "text-mut hover:text-fg")}>{m === "fast" ? "Fast" : "Standard"}</button>
          ))}
        </div>
      </div>
      <textarea value={list} onChange={(e) => setList(e.target.value)} rows={6} spellCheck={false} aria-label="Starknet recipients"
        placeholder={"One per line: starknet_address amount\n0x0123...abcd 25\n0x0456...ef01 10.5"}
        className="w-full rounded-xl border border-white/[0.1] bg-transparent p-3 font-mono text-xs outline-none focus:border-white/25" />
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <label htmlFor="cctp-multi-each" className="text-mut">Same amount for everyone</label>
        <input id="cctp-multi-each" value={each} onChange={(e) => setEach(e.target.value.replace(/[^\d.]/g, ""))} inputMode="decimal" placeholder="optional" className="w-24 rounded-lg border border-white/[0.1] bg-transparent px-2 py-1" />
        <span className="ms-auto text-mut">{plan.rows.length} recipient{plan.rows.length === 1 ? "" : "s"} · {usdc(plan.total)} USDC</span>
      </div>
      {plan.errors.slice(0, 4).map((e) => <p key={e} className="text-xs text-danger">{e}</p>)}
      {tooMany && <p className="text-xs text-danger">At most {CCTP_MULTI_MAX} recipients per run.</p>}
      {!evm.address ? <ConnectWallet fullWidth /> : (
        <button type="button" disabled={!ok || !!busy} onClick={() => void send()} className="w-full rounded-xl bg-acc py-2.5 text-sm font-bold text-[#1a0b08] disabled:opacity-40">
          {busy || (ok ? `Send ${usdc(plan.total)} USDC to ${plan.rows.length} on Starknet` : "Paste recipients")}
        </button>
      )}

      {sent.length > 0 && (
        <div className="rounded-xl border border-white/[0.08] p-3" data-cctp-multi-sent>
          <div className="mb-2 flex items-center justify-between text-xs">
            <span className="font-semibold">Transfers to mint on Starknet</span>
            <span className="text-mut">{ready.length} ready · {sent.filter((x) => x.status === "pending").length} waiting for Circle</span>
          </div>
          <ul className="max-h-48 space-y-1 overflow-y-auto text-xs">
            {sent.map((x) => (
              <li key={x.tx} className="flex items-center gap-2">
                <span className="num text-mut">{shortAddr(x.to)}</span>
                <span className="num">{usdc(x.got ?? x.raw)} USDC</span>
                <span className={clsx("ms-auto", x.status === "minted" ? "text-up" : x.status === "ready" ? "text-acc" : "text-mut")}>{x.status === "minted" ? "minted" : x.status === "ready" ? "ready" : "waiting"}</span>
              </li>
            ))}
          </ul>
          {!conn ? <div className="mt-2"><StarknetConnect /></div> : (
            <button type="button" disabled={!ready.length || !!busy} onClick={() => void mintReady()} className="mt-2 w-full rounded-lg border border-acc/50 py-2 text-xs font-bold text-acc disabled:opacity-40">
              {busy && busy.startsWith("Mint") ? busy : `Mint ${ready.length} ready on Starknet`}
            </button>
          )}
          <p className="mt-1.5 text-[11px] text-mut">Anyone can submit a mint; it only ever pays the address sealed in Circle&apos;s message. Saved in this browser until minted.</p>
        </div>
      )}
    </div>
  );
}
