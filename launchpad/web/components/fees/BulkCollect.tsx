"use client";
// Owner bulk fee collection on /dev/fees: every launch with a collectable LP fee, on every chain the
// dashboard reads, plus the UniPad TON curves. "Collect all" or collect-selected, chain by chain:
//   EVM       collectFees(token) on each locker, batched with lib/client/walletBatch (≤10 per batch,
//             one-by-one fallback; a landed batch is never resent, a rerun rebuilds from the chain)
//   Starknet  every collect call in ONE multicall per 20 launches
//   TON       ClaimFees to each curve, 4 messages per TonConnect transaction
//   Sui/Aptos fees are paid out inside every trade: nothing accrues, nothing to collect
// Totals per chain and asset are shown before signing; each item reports its result + tx link.
// Items worth less than `minUsd` (about the gas to collect them) are skipped unless the toggle is off.
// Every call here is permissionless (it pays the split the contract fixes); the panel is shown to
// the platform owner only (/api/viewer-role), it grants nothing.
import { useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { getAccount, switchChain } from "wagmi/actions";
import { encodeFunctionData, getAddress, parseAbi, type Address } from "viem";
import { TonConnectButton, useTonConnectUI } from "@tonconnect/ui-react";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { chainMeta } from "@/lib/chains";
import { fmtRaw, fmtFeeUsd, type ChainFees, type FeeRow } from "@/lib/fees";
import { errText, isRejection, sendWalletCalls, type WalletCall } from "@/lib/client/walletBatch";
import { useStarknetWallet, connectStarknet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { waitStarknetTx } from "@/lib/client/starknetTx";
import { TON_LIVE, tonExplorer } from "@/lib/ton/config";
import { claimFeesBody } from "@/lib/ton/core";
import { TonProvider } from "@/components/ton/TonProvider";

const COLLECT_ABI = parseAbi(["function collectFees(address token) returns (uint256, uint256)"]);
type StarknetCall = { contract_address: string; entry_point: string; calldata: string[] };

interface Amount { symbol: string; raw: bigint; decimals: number }
interface Item {
  id: string;
  chain: string;
  chainLabel: string;
  kind: "evm" | "starknet" | "ton";
  symbol: string;
  href: string;
  usd: number | null;
  amounts: Amount[];
  evm?: { chainId: number; call: WalletCall };
  starknet?: StarknetCall[];
  ton?: { to: string; network: "-239" | "-3"; tonKey: string };
}
type Result = { state: "pending" | "ok" | "failed" | "skipped"; tx?: string; url?: string; note?: string };

const evmTxUrl = (chain: string, h: string) => { const e = chainMeta(chain)?.explorer; return e && h ? `${e}/tx/${h}` : undefined; };

function itemsFromFees(c: ChainFees & { chain?: string }, chainKey: string, label: string): Item[] {
  const out: Item[] = [];
  for (const r of (c.rows ?? []) as FeeRow[]) {
    const col = r.lp.collect;
    if (!col || r.lp.state !== "ok" || r.lp.amounts.every((a) => a.raw === "0")) continue;
    const amounts = r.lp.amounts.map((a) => ({ symbol: a.symbol, raw: BigInt(a.raw), decimals: a.decimals }));
    const usd = r.lp.usd.creator === null || r.lp.usd.platform === null || r.lp.usd.holders === null ? null : r.lp.usd.creator + r.lp.usd.platform + r.lp.usd.holders;
    const base = { id: `${chainKey}:${r.token}`, chain: chainKey, chainLabel: label, symbol: r.symbol, href: r.href, usd, amounts };
    if (col.kind === "evm") {
      out.push({ ...base, kind: "evm", evm: { chainId: col.chainId, call: { to: getAddress(col.to) as Address, data: encodeFunctionData({ abi: COLLECT_ABI, functionName: "collectFees", args: [getAddress(col.args[0]) as Address] }) } } });
    } else {
      out.push({ ...base, kind: "starknet", starknet: col.calls });
    }
  }
  return out;
}

function Inner() {
  const { address, isConnected } = useAccount();
  const sn = useStarknetWallet();
  const [tonUi] = useTonConnectUI();
  const [owner, setOwner] = useState(false);
  const [items, setItems] = useState<Item[] | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [skipDust, setSkipDust] = useState(true);
  const [minUsd, setMinUsd] = useState("1");
  const [res, setRes] = useState<Record<string, Result>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!address) { setOwner(false); return; }
    fetch(withBase(`/api/viewer-role?address=${address}`)).then((r) => r.json()).then((j) => setOwner(!!j.owner)).catch(() => setOwner(false));
  }, [address]);

  async function load() {
    setItems(null);
    const list = await fetch(withBase("/api/fees"), { cache: "no-store" }).then((r) => r.json()).catch(() => ({ chains: [] }));
    const all: Item[] = [];
    const n: string[] = [];
    await Promise.all((list.chains ?? []).filter((c: { kind: string; live: boolean }) => c.kind !== "other" || c.live).map(async (c: { key: string; label: string; kind: string }) => {
      const d = await fetch(withBase(`/api/fees?chain=${c.key}`), { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (!d) { n.push(`${c.label}: could not be read (not zero)`); return; }
      all.push(...itemsFromFees(d, c.key, c.label));
      if (d.totals?.unreadRows) n.push(`${c.label}: ${d.totals.unreadRows} launches unread`);
    }));
    for (const t of TON_LIVE) {
      const m = await fetch(withBase(`/api/ton?op=markets&chain=${t.key}&limit=48`), { cache: "no-store" }).then((r) => r.json()).catch(() => null);
      for (const l of m?.launches ?? []) {
        const c = BigInt(l.creatorFees), p = BigInt(l.platformFees);
        if (c < 10_000_000n && p < 10_000_000n) continue; // below the curve's 0.01 TON payout floor
        all.push({ id: `${t.key}:${l.curve}`, chain: t.key, chainLabel: t.label, kind: "ton", symbol: l.symbol, href: `/token/${l.curve}?chain=${t.key}`, usd: null, amounts: [{ symbol: "TON", raw: c + p, decimals: 9 }], ton: { to: l.curve, network: t.tonConnectChain, tonKey: t.key } });
      }
    }
    n.push("Sui and Aptos: fees are paid out inside every trade, so nothing waits to be collected.");
    all.sort((a, b) => a.chainLabel.localeCompare(b.chainLabel) || (b.usd ?? -1) - (a.usd ?? -1));
    setItems(all);
    setNotes(n);
    setSel(new Set(all.map((i) => i.id)));
    setRes({});
  }
  useEffect(() => { if (owner) void load(); }, [owner]);

  const min = Number(minUsd) || 0;
  const isDust = (i: Item) => skipDust && i.usd !== null && i.usd < min;
  const chosen = useMemo(() => (items ?? []).filter((i) => sel.has(i.id) && !isDust(i)), [items, sel, skipDust, min]); // eslint-disable-line react-hooks/exhaustive-deps

  // totals per chain and asset, of what would be collected
  const totals = useMemo(() => {
    const m = new Map<string, { label: string; usd: number | null; per: Map<string, Amount> }>();
    for (const i of chosen) {
      const t = m.get(i.chain) ?? { label: i.chainLabel, usd: 0, per: new Map() };
      t.usd = t.usd === null || i.usd === null ? null : t.usd + i.usd;
      for (const a of i.amounts) {
        const k = `${a.symbol}:${a.decimals}`;
        const cur = t.per.get(k);
        t.per.set(k, { ...a, raw: (cur?.raw ?? 0n) + a.raw });
      }
      m.set(i.chain, t);
    }
    return [...m.entries()];
  }, [chosen]);

  if (!isConnected || !owner) return null;
  const done = new Set<string>(); // ids that landed in the current run
  const mark = (ids: string[], r: Result) => {
    if (r.state === "ok") for (const id of ids) done.add(id);
    setRes((x) => { const y = { ...x }; for (const id of ids) y[id] = r; return y; });
  };

  async function run(list: Item[]) {
    setBusy(true);
    const byChain = new Map<string, Item[]>();
    for (const i of list) byChain.set(i.chain, [...(byChain.get(i.chain) ?? []), i]);
    for (const [chain, xs] of byChain) {
      mark(xs.map((x) => x.id), { state: "pending" });
      try {
        if (xs[0].kind === "evm") {
          const chainId = xs[0].evm!.chainId;
          if (getAccount(wagmiConfig).chainId !== chainId) await switchChain(wagmiConfig, { chainId });
          await sendWalletCalls({
            chainId, calls: xs.map((x) => x.evm!.call),
            onLanded: (idx, h) => mark(idx.map((k) => xs[k].id), { state: "ok", tx: h, url: evmTxUrl(chain, h) }),
          });
        } else if (xs[0].kind === "starknet") {
          let conn = sn.conn;
          if (!conn) {
            const w = sn.wallets[0];
            if (!w) throw new Error("No Starknet wallet found. Install Argent or Braavos.");
            conn = await connectStarknet(w);
          }
          for (let k = 0; k < xs.length; k += 20) {
            const part = xs.slice(k, k + 20);
            const h = await executeStarknet(conn, part.flatMap((x) => x.starknet!));
            const r = await waitStarknetTx(h);
            mark(part.map((x) => x.id), r.state === "succeeded" ? { state: "ok", tx: h, url: `https://voyager.online/tx/${h}` } : { state: "failed", tx: h, note: r.state === "reverted" ? `reverted${r.reason ? `: ${r.reason}` : ""}` : "still pending" });
          }
        } else {
          const net = xs[0].ton!.network;
          if (tonUi.account?.chain !== net) throw new Error(`Connect a TON wallet on ${xs[0].chainLabel}.`);
          for (let k = 0; k < xs.length; k += 4) {
            const part = xs.slice(k, k + 4);
            const r = await tonUi.sendTransaction({
              validUntil: Math.floor(Date.now() / 1000) + 300, network: net,
              messages: part.map((x) => ({ address: x.ton!.to, amount: "50000000", payload: claimFeesBody().toBoc().toString("base64") })),
            });
            const cfg = TON_LIVE.find((t) => t.key === xs[0].ton!.tonKey)!;
            for (const x of part) mark([x.id], { state: "ok", note: "sent", url: tonExplorer(cfg, x.ton!.to), tx: r.boc.slice(0, 12) });
          }
        }
      } catch (e) {
        const left = xs.filter((x) => !done.has(x.id)).map((x) => x.id);
        mark(left, { state: isRejection(e) ? "skipped" : "failed", note: isRejection(e) ? "cancelled in the wallet" : errText(e) });
      }
    }
    setBusy(false);
    setTimeout(() => void load(), 8000);
  }

  return (
    <section className="glass space-y-3 p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Bulk collect (owner)</h2>
        <div className="flex items-center gap-2">
          {TON_LIVE.length > 0 && <TonConnectButton />}
          <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={() => void load()}>Refresh</button>
        </div>
      </div>
      <label className="flex items-center gap-2 text-xs">
        <input type="checkbox" checked={skipDust} onChange={(e) => setSkipDust(e.target.checked)} />
        Skip launches worth under $<input className="input w-16 py-0.5" value={minUsd} onChange={(e) => setMinUsd(e.target.value)} /> (about the gas to collect one)
      </label>
      {items === null ? <p className="text-mut">Reading every chain…</p> : items.length === 0 ? <p className="text-mut">Nothing to collect right now.</p> : (
        <>
          <div className="space-y-1 text-xs">
            {totals.map(([k, t]) => (
              <div key={k}><b>{t.label}</b>: {[...t.per.values()].map((a) => `${fmtRaw(a.raw.toString(), a.decimals)} ${a.symbol}`).join(" + ")} {t.usd !== null && t.usd > 0 ? `(${fmtFeeUsd(t.usd)})` : ""}</div>
            ))}
          </div>
          <div className="flex gap-2">
            <button type="button" className="btn-primary btn-sm" disabled={busy || chosen.length === 0} onClick={() => void run(chosen)}>{busy ? "Confirm in your wallets…" : `Collect selected (${chosen.length})`}</button>
            <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={() => { const all = (items ?? []).filter((i) => !isDust(i)); setSel(new Set(all.map((i) => i.id))); void run(all); }}>Collect all</button>
          </div>
          <table className="w-full text-xs">
            <tbody>
              {items.map((i) => {
                const r = res[i.id];
                return (
                  <tr key={i.id} className={`border-t border-line ${isDust(i) ? "opacity-50" : ""}`}>
                    <td className="py-1"><input type="checkbox" checked={sel.has(i.id)} disabled={busy} onChange={(e) => setSel((s) => { const n = new Set(s); if (e.target.checked) n.add(i.id); else n.delete(i.id); return n; })} /></td>
                    <td>{i.chainLabel}</td>
                    <td><a className="hover:text-acc" href={withBase(i.href)}>{i.symbol}</a></td>
                    <td>{i.amounts.map((a) => `${fmtRaw(a.raw.toString(), a.decimals)} ${a.symbol}`).join(" + ")}</td>
                    <td>{i.usd === null ? "-" : fmtFeeUsd(i.usd)}{isDust(i) ? " · skipped (dust)" : ""}</td>
                    <td className="text-right">
                      {r?.state === "ok" ? (r.url ? <a className="text-up underline" href={r.url} target="_blank" rel="noreferrer">collected</a> : <span className="text-up">collected</span>)
                        : r?.state === "failed" ? <span className="text-down" title={r.note}>failed{r.note ? `: ${r.note.slice(0, 60)}` : ""}</span>
                        : r?.state === "skipped" ? <span className="text-mut">{r.note}</span>
                        : r?.state === "pending" ? <span className="text-mut">…</span> : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
      {notes.length > 0 && <ul className="text-[11px] text-mut">{notes.map((n) => <li key={n}>{n}</li>)}</ul>}
    </section>
  );
}

export function BulkCollect() {
  return <TonProvider><Inner /></TonProvider>;
}
