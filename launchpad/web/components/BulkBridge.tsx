"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAccount, useChainId, useSwitchChain } from "wagmi";
import { formatUnits, parseUnits } from "viem";
import { ASSET_CHAINS, SOURCE_CHAINS, assetChainById, type AssetToken, canSendFrom } from "@/lib/assets";
import { useLiveTick } from "@/lib/client/useLiveTick";
import { assetTokens, assetQuote, assetBalance, executeAssetBridge, lifiScanUrl, type AssetQuote } from "@/lib/client/assetBridge";
import { ConnectWallet } from "@/components/ConnectWallet";
import { BulkManyToMany } from "@/components/BulkManyToMany";
import { BulkArcBridge } from "@/components/BulkArcBridge";
import { MultiBridge } from "@/components/MultiBridge";
import { Logo, Picker, ChainTrigger, chainTile, tokenRow, useChainList } from "@/components/PickerKit";
import { useToast } from "@/components/Toast";
import { shortAddr } from "@/lib/format";
import { parseRecipients } from "@/lib/bulkRecipients";
import { INKPAD, INKPAD_SITE } from "@/lib/inkpad/site";

const MAX_ROWS = 100;

type RowState = "idle" | "quoting" | "ready" | "sending" | "sent" | "error";
interface Row {
  address: string;
  amount: string;
  state: RowState;
  quote?: AssetQuote;
  txHash?: string;
  error?: string;
}

const fmtAmt = (raw: bigint, dec: number) => {
  const n = Number(formatUnits(raw, dec));
  return n === 0 ? "0" : n < 0.000001 ? "<0.000001" : n.toLocaleString("en-US", { maximumFractionDigits: 6 });
};

/** Bulk cross-chain send: ONE connected wallet -> up to 100 recipients, each getting its own
 *  routed transfer. Every transaction is signed by the user's wallet - we never hold keys,
 *  so "many wallets -> one" is done by connecting each wallet in turn against a pinned
 *  destination (there is no safe way for a website to sign for wallets it doesn't control). */
export function BulkBridge() {
  const { address, isConnected } = useAccount();
  const walletChainId = useChainId();
  const { switchChain } = useSwitchChain();
  const toast = useToast();

  // (INK Launcher's own build opens on ETH from Base to Ink, and has no Arc tab)
  const [fromId, setFromId] = useState(INKPAD_SITE ? 8453 : 1);
  const [toId, setToId] = useState<number>(INKPAD_SITE ? INKPAD.chainId : 42161);
  const [symbol, setSymbol] = useState(INKPAD_SITE ? "ETH" : "USDC");
  const [sourceList, setSourceList] = useState<AssetToken[] | null>(null);
  const [destList, setDestList] = useState<AssetToken[] | null>(null);
  // picker state (shared futuristic chain grid + searchable asset list)
  const [openPick, setOpenPick] = useState<"from" | "to" | "asset" | null>(null);
  const [chainQuery, setChainQuery] = useState("");
  const [assetQuery, setAssetQuery] = useState("");
  const [assetList, setAssetList] = useState<AssetToken[] | null>(null);
  const chainList = useChainList(chainQuery);

  const [sub, setSub] = useState<"multi" | "one2many" | "many2many" | "arc">("multi");
  const [text, setText] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [parseErrors, setParseErrors] = useState<string[]>([]);
  const [bal, setBal] = useState<bigint>(0n);
  const [running, setRunning] = useState(false);
  const stopRef = useRef(false);

  const fromChain = assetChainById(fromId)!;
  const toChain = assetChainById(toId)!;
  const wrongChain = isConnected && walletChainId !== fromId;

  // per-chain asset resolution (same rule as the single bridge: symbol in, address per chain)
  useEffect(() => { assetTokens(fromId, symbol).then(setSourceList).catch(() => setSourceList([])); }, [fromId, symbol]);
  useEffect(() => { assetTokens(toId, symbol).then(setDestList).catch(() => setDestList([])); }, [toId, symbol]);
  // browsable list for the asset picker (searches the source chain's full token list)
  useEffect(() => { assetTokens(fromId, assetQuery).then(setAssetList).catch(() => setAssetList([])); }, [fromId, assetQuery]);
  const fromToken = useMemo(() => sourceList?.find((t) => t.symbol === symbol) ?? null, [sourceList, symbol]);
  const toToken = useMemo(() => destList?.find((t) => t.symbol === symbol) ?? null, [destList, symbol]);

  // Live: every live tick (2.5 s while visible, at once on focus / after a send); a failed read keeps the last value.
  const tick = useLiveTick();
  const balFor = fromToken && address ? `${fromId}:${fromToken.address}:${address}`.toLowerCase() : "";
  useEffect(() => { setBal(0n); }, [balFor]);
  const loadBal = useCallback(async () => {
    if (!fromToken || !address) return setBal(0n);
    try { setBal(await assetBalance(fromId, fromToken.address, address)); } catch { /* keep the last good read */ }
  }, [fromToken, address, fromId]);
  useEffect(() => { loadBal(); }, [loadBal, tick]);

  // Carry completed rows across a re-parse. This effect fires on every keystroke, and a
  // bridge transfer cannot be undone - resetting a "sent" row to "idle" would put it back
  // under the Send button. Recipients are already deduped by parseRows, so the address
  // plus the amount is a unique identity.
  useEffect(() => {
    const { rows: r, errors } = parseRecipients(text, MAX_ROWS);
    setRows((prev) => {
      const done = new Map(prev.filter((x) => x.state === "sent").map((x) => [`${x.address.toLowerCase()}|${x.amount}`, x]));
      return r.map((row) => {
        const prior = done.get(`${row.address.toLowerCase()}|${row.amount}`);
        return prior
          ? { ...row, state: prior.state, txHash: prior.txHash, quote: prior.quote }
          : { ...row, state: "idle" as RowState };
      });
    });
    setParseErrors(errors);
  }, [text]);

  const totalRaw = useMemo(() => {
    if (!fromToken) return 0n;
    try { return rows.reduce((s, r) => s + parseUnits(r.amount, fromToken.decimals), 0n); } catch { return 0n; }
  }, [rows, fromToken]);
  const overBal = isConnected && totalRaw > 0n && totalRaw > bal;

  const setRow = (i: number, patch: Partial<Row>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  /** Quote every row (sequential, so we stay well inside the upstream rate limit). */
  async function quoteAll() {
    if (!fromToken || !toToken) return;
    setRunning(true); stopRef.current = false;
    for (let i = 0; i < rows.length; i++) {
      if (stopRef.current) break;
      setRow(i, { state: "quoting", error: undefined });
      try {
        const q = await assetQuote({
          fromChain: fromId, toChain: toId,
          fromToken: fromToken.address, toToken: toToken.address,
          fromAmount: parseUnits(rows[i].amount, fromToken.decimals),
          fromAddress: address!, toAddress: rows[i].address,
        });
        setRow(i, { state: "ready", quote: q });
      } catch (e: any) {
        setRow(i, { state: "error", error: e?.message || "no route" });
      }
    }
    setRunning(false);
  }

  /** Send every quoted row, one signature at a time (the first ERC-20 row also approves). */
  async function sendAll() {
    if (!fromToken) return;
    setRunning(true); stopRef.current = false;
    let ok = 0, failed = 0;
    for (let i = 0; i < rows.length; i++) {
      if (stopRef.current) break;
      const r = rows[i];
      if (r.state === "sent") continue;
      let q = r.quote;
      try {
        if (!q) {
          setRow(i, { state: "quoting" });
          q = await assetQuote({
            fromChain: fromId, toChain: toId,
            fromToken: fromToken.address, toToken: toToken!.address,
            fromAmount: parseUnits(r.amount, fromToken.decimals),
            fromAddress: address!, toAddress: r.address,
          });
          setRow(i, { quote: q });
        }
        setRow(i, { state: "sending", error: undefined });
        const h = await executeAssetBridge(q, fromToken.address);
        setRow(i, { state: "sent", txHash: h });
        ok++;
      } catch (e: any) {
        setRow(i, { state: "error", error: e?.shortMessage ?? e?.message ?? "failed" });
        failed++;
        // a user rejection usually means "stop the batch"
        if (/reject|denied/i.test(String(e?.message ?? ""))) { stopRef.current = true; break; }
      }
    }
    setRunning(false);
    loadBal();
    toast({ kind: failed ? "err" : "ok", text: `Bulk send finished - ${ok} sent${failed ? `, ${failed} failed` : ""}.` });
  }

  const sentCount = rows.filter((r) => r.state === "sent").length;
  const readyCount = rows.filter((r) => r.state === "ready").length;

  return (
    <div className="glass space-y-3 p-4">
      {/* one wallet -> many, or a full many -> many plan */}
      <div className="grid grid-cols-2 gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.02] p-1 sm:grid-cols-4">
        {([["multi", "Multi-wallet · any chain"], ["one2many", "One -> many (LI.FI)"], ["many2many", "Many -> many (LI.FI)"], ["arc", "To / from Arc (CCTP)"]] as const).filter(([m]) => !(INKPAD_SITE && m === "arc")).map(([m, label]) => (
          <button key={m} onClick={() => setSub(m)} aria-pressed={sub === m}
            className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${sub === m ? "bg-acc/15 text-acc" : "text-mut hover:text-fg"}`}>
            {INKPAD_SITE ? label.replace("->", "→") : label}
          </button>
        ))}
      </div>

      {sub === "arc" && <BulkArcBridge />}
      {sub === "multi" && <MultiBridge />}

      {sub !== "arc" && sub !== "multi" && (<>
      {/* route - same futuristic chain grid as the single bridge */}
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="relative">
          <div className="label mb-1">From</div>
          <ChainTrigger chain={fromChain} open={openPick === "from"} label="From" onClick={() => setOpenPick(openPick === "from" ? null : "from")} />
          <Picker open={openPick === "from"} onClose={() => setOpenPick(null)} items={chainList.filter((c) => c.id !== toId && canSendFrom(c.id))}
            onPick={(c) => setFromId(c.id)} onSearch={setChainQuery} placeholder={`Search ${SOURCE_CHAINS.length} chains you can send from…`}
            render={chainTile} variant="grid" selected={(c) => c.id === fromId} />
        </div>
        <div className="relative">
          <div className="label mb-1">To</div>
          <ChainTrigger chain={toChain} open={openPick === "to"} label="To" onClick={() => setOpenPick(openPick === "to" ? null : "to")} />
          <Picker open={openPick === "to"} onClose={() => setOpenPick(null)} items={chainList.filter((c) => c.id !== fromId)}
            onPick={(c) => setToId(c.id)} onSearch={setChainQuery} placeholder={`Search ${ASSET_CHAINS.length} destination chains…`}
            render={chainTile} variant="grid" selected={(c) => c.id === toId} />
        </div>
      </div>

      {/* asset - searchable across the chain's full token list */}
      <div className="relative">
        <div className="label mb-1">Asset</div>
        <button onClick={() => setOpenPick(openPick === "asset" ? null : "asset")}
          className="flex w-full items-center gap-2.5 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 py-2.5 text-left transition hover:border-white/20">
          {fromToken ? <Logo src={fromToken.logoURI} alt={symbol} size={20} /> : <Logo alt={symbol} size={20} />}
          <span className="flex-1 truncate font-semibold text-fg">{symbol}</span>
          {!fromToken && <span className="text-[10px] text-warn">not on {fromChain.name}</span>}
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" className="shrink-0 text-mut">
            <path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <Picker open={openPick === "asset"} onClose={() => { setOpenPick(null); setAssetQuery(""); }} items={assetList ?? []}
          onPick={(t) => setSymbol(t.symbol)} onSearch={setAssetQuery}
          placeholder="Search name, symbol or paste an address…" render={tokenRow} selected={(t) => t.symbol === symbol} />
        <div className="mt-1 text-[11px] text-mut">
          {fromToken && toToken ? <>routes {symbol} {fromChain.name} -&gt; {toChain.name}</> : <span className="text-warn">{symbol} isn&apos;t available on both chains</span>}
          {isConnected && fromToken && <> · balance <b className="text-fg">{fmtAmt(bal, fromToken.decimals)} {symbol}</b></>}
        </div>
      </div>
      </>)}

      {sub === "many2many" && <BulkManyToMany defSymbol={symbol} defFrom={fromId} defTo={toId} />}

      {sub === "one2many" && (<>
      {/* recipients */}
      <div>
        <div className="mb-1 flex items-center justify-between">
          <span className="label">Recipients - one per line ({rows.length}/{MAX_ROWS})</span>
          <div className="flex items-center gap-2 text-[11px]">
            <label className="cursor-pointer rounded-lg border border-acc/40 bg-acc/10 px-2 py-1 font-semibold text-acc transition hover:bg-acc/20">
              Upload CSV
              <input aria-label="Upload bridge transfer list" type="file" accept=".csv,text/csv,text/plain" className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0]; e.currentTarget.value = "";
                  if (!f) return;
                  if (f.size > 512 * 1024) return toast({ kind: "err", text: "CSV too large (max 512KB)." });
                  const fr = new FileReader();
                  fr.onload = () => { setText(String(fr.result ?? "").trim()); toast({ kind: "ok", text: `Loaded ${f.name}.` }); };
                  fr.onerror = () => toast({ kind: "err", text: "Couldn't read that file." });
                  fr.readAsText(f);
                }} />
            </label>
            <button
              onClick={() => {
                const body = ["address,amount", "0x1111111111111111111111111111111111111111,100", "0x2222222222222222222222222222222222222222,50.5"].join("\n");
                const url = URL.createObjectURL(new Blob([body], { type: "text/csv;charset=utf-8" }));
                const a = document.createElement("a"); a.href = url; a.download = INKPAD_SITE ? "ink-recipients-template.csv" : "0xvault-recipients-template.csv"; a.click();
                setTimeout(() => URL.revokeObjectURL(url), 60_000);
              }}
              className="text-mut transition hover:text-acc">template</button>
            {rows.length > 0 && <button onClick={() => setText("")} className="tap text-mut transition hover:text-danger">clear</button>}
          </div>
        </div>
        <textarea value={text} onChange={(e) => setText(e.target.value)} spellCheck={false}
          placeholder={"0xAbC…123, 25\n0xDeF…456, 10.5\n0x789…abc 100"}
          className="input min-h-[120px] w-full font-mono text-xs" />
        {parseErrors.length > 0 && (
          <ul className="mt-1.5 space-y-0.5 text-[11px] text-warn">{parseErrors.slice(0, 4).map((e, i) => <li key={i}>· {e}</li>)}</ul>
        )}
      </div>

      {/* totals */}
      {rows.length > 0 && fromToken && (
        <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-2.5 text-[11px]">
          <div className="flex items-center justify-between"><span className="text-mut">Recipients</span><span className="font-mono text-fg">{rows.length}</span></div>
          <div className="flex items-center justify-between"><span className="text-mut">Total to send</span>
            <span className={`font-mono font-bold ${overBal ? "text-danger" : "text-fg"}`}>{fmtAmt(totalRaw, fromToken.decimals)} {symbol}</span></div>
          {overBal && <div className="mt-1 text-danger">Exceeds your balance on {fromChain.name}.</div>}
          <div className="mt-1 text-mut">Each recipient is a separate transfer - you’ll sign {rows.length} transaction{rows.length > 1 ? "s" : ""}, plus one approval.</div>
        </div>
      )}

      {/* per-row progress */}
      {rows.length > 0 && (
        <div className="max-h-56 overflow-auto rounded-lg border border-white/[0.06]">
          {rows.map((r, i) => (
            <div key={i} className="flex items-center gap-2 border-b border-white/[0.04] px-2.5 py-1.5 text-[11px] last:border-0">
              <span className="w-5 shrink-0 text-mut">{i + 1}</span>
              <span className="flex-1 truncate font-mono text-fg">{shortAddr(r.address)}</span>
              <span className="shrink-0 font-mono text-mut">{r.amount} {symbol}</span>
              <span className="w-20 shrink-0 text-right">
                {r.state === "sent" ? <a href={lifiScanUrl(r.txHash!)} target="_blank" rel="noopener noreferrer" className="text-up hover:underline">sent ↗</a>
                  : r.state === "sending" ? <span className="text-acc">signing…</span>
                  : r.state === "quoting" ? <span className="text-mut">quoting…</span>
                  : r.state === "ready" ? <span className="text-acc">ready</span>
                  : r.state === "error" ? <span className="text-danger" title={r.error}>failed</span>
                  : <span className="text-mut">-</span>}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* actions */}
      {!isConnected ? (
        <ConnectWallet />
      ) : wrongChain ? (
        <button onClick={() => switchChain({ chainId: fromId }, { onError: (e: any) => toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Couldn't switch network" }) })}
          className="btn-primary w-full">Switch wallet to {fromChain.name}</button>
      ) : (
        <div className="flex gap-2">
          <button onClick={quoteAll} disabled={running || !rows.length || !fromToken || !toToken} className="btn-ghost flex-1">
            {running && readyCount < rows.length ? "Quoting…" : "Preview routes"}
          </button>
          <button onClick={sendAll} disabled={running || !rows.length || !fromToken || !toToken || overBal} className="btn-primary flex-1">
            {running ? "Sending…" : sentCount ? `Send remaining (${rows.length - sentCount})` : `Send to ${rows.length} wallet${rows.length > 1 ? "s" : ""}`}
          </button>
        </div>
      )}
      {running && <button onClick={() => { stopRef.current = true; }} className="w-full text-center text-[11px] text-mut hover:text-danger">stop after the current one</button>}
      </>)}

      <p className="text-center text-[10px] leading-relaxed text-mut">
        Each sending wallet signs its own transfers.{INKPAD_SITE && sub === "multi" ? "" : " We never ask for private keys."}
      </p>
    </div>
  );
}
