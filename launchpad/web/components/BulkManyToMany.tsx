"use client";
import { INKPAD_SITE } from "@/lib/inkpad/site";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount, useChainId } from "wagmi";
import { parseUnits, isAddress, getAddress } from "viem";
import { ASSET_CHAINS, assetChainById, type AssetToken } from "@/lib/assets";
import { assetTokens, assetQuote, executeAssetBridge, lifiScanUrl } from "@/lib/client/assetBridge";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import { shortAddr } from "@/lib/format";
import { ChainIcon } from "./PickerKit";
import { recipientBlockReason } from "@/lib/recipientSafety";

/** what a downloaded file is called after */
const FILE = INKPAD_SITE ? "ink" : "0xvault";

const MAX_ROWS = 100;

type RowState = "idle" | "quoting" | "sending" | "sent" | "error";
interface PlanRow {
  from: string;        // source wallet (must connect to sign)
  to: string;          // destination wallet
  amount: string;
  symbol: string;
  fromChainId: number;
  toChainId: number;
  state: RowState;
  txHash?: string;
  error?: string;
}

/** Stable identity of a transfer, used to carry a completed row across a re-parse. */
const rowKey = (r: Pick<PlanRow, "from" | "to" | "amount" | "symbol" | "fromChainId" | "toChainId">) =>
  `${r.from.toLowerCase()}|${r.to.toLowerCase()}|${r.amount}|${r.symbol.toUpperCase()}|${r.fromChainId}|${r.toChainId}`;

/** Resolve a chain token: id ("1"), key ("eth") or name ("Ethereum"), case-insensitive. */
function resolveChain(tok: string, fallback: number): number | null {
  const t = tok.trim().toLowerCase();
  if (!t) return fallback;
  if (/^\d+$/.test(t)) return ASSET_CHAINS.some((c) => c.id === Number(t)) ? Number(t) : null;
  const c = ASSET_CHAINS.find((x) => x.key.toLowerCase() === t || x.name.toLowerCase() === t || x.name.toLowerCase().replace(/\s+/g, "") === t);
  return c ? c.id : null;
}

/** A CSV header row we should skip silently rather than report as an error. */
const isHeader = (parts: string[]) =>
  parts.length > 0 && !isAddress(parts[0]) && /^(source|from|sender|wallet|address)/i.test(parts[0]);

/** Parse plan lines: `sourceWallet, destWallet, amount [, asset] [, fromChain] [, toChain]`
 *  Accepts pasted text OR an uploaded CSV (quoted fields and a header row are handled). */
function parsePlan(text: string, defSymbol: string, defFrom: number, defTo: number): { rows: PlanRow[]; errors: string[] } {
  const rows: PlanRow[] = [];
  const errors: string[] = [];
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  for (const [i, line] of lines.entries()) {
    if (rows.length >= MAX_ROWS) { errors.push(`Only the first ${MAX_ROWS} rows are used.`); break; }
    const p = line.split(/[,;\t]+|\s{2,}|\s+/)
      .map((s) => s.trim().replace(/^["']|["']$/g, "")) // strip CSV quoting
      .filter(Boolean);
    if (isHeader(p)) continue; // CSV header row
    const [src, dst, amt, sym, fc, tc] = p;
    if (!isAddress(src ?? "")) { errors.push(`Line ${i + 1}: source "${(src ?? "").slice(0, 12)}…" isn't a valid address`); continue; }
    if (!isAddress(dst ?? "")) { errors.push(`Line ${i + 1}: destination "${(dst ?? "").slice(0, 12)}…" isn't a valid address`); continue; }
    { const blocked = recipientBlockReason(dst!); if (blocked) { errors.push(`Line ${i + 1}: ${blocked}`); continue; } }
    if (!amt || !(Number(amt) > 0) || !isFinite(Number(amt))) { errors.push(`Line ${i + 1}: missing/invalid amount`); continue; }
    const fromChainId = resolveChain(fc ?? "", defFrom);
    const toChainId = resolveChain(tc ?? "", defTo);
    if (fromChainId === null) { errors.push(`Line ${i + 1}: unknown source chain "${fc}"`); continue; }
    if (toChainId === null) { errors.push(`Line ${i + 1}: unknown destination chain "${tc}"`); continue; }
    if (fromChainId === toChainId) { errors.push(`Line ${i + 1}: source and destination chain are the same`); continue; }
    rows.push({
      from: getAddress(src), to: getAddress(dst), amount: amt,
      symbol: (sym || defSymbol).toUpperCase(), fromChainId, toChainId, state: "idle",
    });
  }
  return { rows, errors };
}

/** MANY → MANY cross-chain batch.
 *  Rows can each have their own source wallet, destination wallet, asset and chain pair.
 *  Execution is grouped by SOURCE WALLET: connect a wallet and every row it owns runs
 *  automatically; then connect the next. A site can never sign for a wallet it doesn't
 *  control, so this guided hand-off is the safe way - we never ask for private keys. */
export function BulkManyToMany({ defSymbol, defFrom, defTo }: { defSymbol: string; defFrom: number; defTo: number }) {
  const { address, isConnected } = useAccount();
  const walletChainId = useChainId();
  const toast = useToast();

  const [text, setText] = useState("");
  const [rows, setRows] = useState<PlanRow[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [running, setRunning] = useState(false);

  // Re-parsing must NEVER forget what has already been sent. Bridge transfers are
  // irreversible, and this effect re-runs on every keystroke and on any parent picker
  // change - blindly replacing rows with freshly-parsed `idle` ones would put completed
  // transfers back on the Run button and send them a second time.
  useEffect(() => {
    const { rows: r, errors: e } = parsePlan(text, defSymbol, defFrom, defTo);
    setRows((prev) => {
      // Identity = the transfer itself. Kept as a multiset so a plan that legitimately
      // repeats the same line twice carries both results, not one result twice.
      const done = new Map<string, PlanRow[]>();
      for (const row of prev) {
        if (row.state !== "sent") continue;
        const k = rowKey(row);
        (done.get(k) ?? done.set(k, []).get(k)!).push(row);
      }
      return r.map((row) => {
        const bucket = done.get(rowKey(row));
        const prior = bucket?.shift();
        return prior ? { ...row, state: prior.state, txHash: prior.txHash } : row;
      });
    });
    setErrors(e);
  }, [text, defSymbol, defFrom, defTo]);

  // group rows by source wallet - each group is one "connect this wallet and run" step
  const groups = useMemo(() => {
    const m = new Map<string, { wallet: string; idx: number[] }>();
    rows.forEach((r, i) => {
      const k = r.from.toLowerCase();
      if (!m.has(k)) m.set(k, { wallet: r.from, idx: [] });
      m.get(k)!.idx.push(i);
    });
    return [...m.values()];
  }, [rows]);

  const activeGroup = useMemo(
    () => (address ? groups.find((g) => g.wallet.toLowerCase() === address.toLowerCase()) ?? null : null),
    [groups, address],
  );

  const setRow = (i: number, patch: Partial<PlanRow>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  // per-chain token resolution cache (symbol is resolved to an address on ITS OWN chain)
  const tokenCache = useMemo(() => new Map<string, AssetToken | null>(), []);
  const resolveToken = useCallback(async (chainId: number, symbol: string): Promise<AssetToken | null> => {
    const key = `${chainId}:${symbol}`;
    if (tokenCache.has(key)) return tokenCache.get(key)!;
    try {
      const list = await assetTokens(chainId, symbol);
      const t = list.find((x) => x.symbol.toUpperCase() === symbol.toUpperCase()) ?? null;
      tokenCache.set(key, t);
      return t;
    } catch { return null; }
  }, [tokenCache]);

  /** Run every row belonging to the currently-connected wallet. */
  async function runActive() {
    if (!activeGroup || !address) return;
    setRunning(true);
    let ok = 0, failed = 0;
    for (const i of activeGroup.idx) {
      const r = rows[i];
      if (r.state === "sent") continue;
      try {
        setRow(i, { state: "quoting", error: undefined });
        const [ft, tt] = await Promise.all([resolveToken(r.fromChainId, r.symbol), resolveToken(r.toChainId, r.symbol)]);
        if (!ft) throw new Error(`${r.symbol} not on ${assetChainById(r.fromChainId)?.name}`);
        if (!tt) throw new Error(`${r.symbol} not on ${assetChainById(r.toChainId)?.name}`);
        const q = await assetQuote({
          fromChain: r.fromChainId, toChain: r.toChainId,
          fromToken: ft.address, toToken: tt.address,
          fromAmount: parseUnits(r.amount, ft.decimals),
          fromAddress: address, toAddress: r.to,
        });
        setRow(i, { state: "sending" });
        const h = await executeAssetBridge(q, ft.address); // switches chain per row as needed
        setRow(i, { state: "sent", txHash: h });
        ok++;
      } catch (e: any) {
        const msg = e?.shortMessage ?? e?.message ?? "failed";
        setRow(i, { state: "error", error: msg });
        failed++;
        if (/reject|denied/i.test(String(msg))) break; // user cancelled → stop this wallet
      }
    }
    setRunning(false);
    toast({ kind: failed ? "err" : "ok", text: `${shortAddr(address)}: ${ok} sent${failed ? `, ${failed} failed` : ""}.` });
  }

  const doneFor = (g: { idx: number[] }) => g.idx.filter((i) => rows[i].state === "sent").length;
  const totalSent = rows.filter((r) => r.state === "sent").length;

  // ── CSV in / out ──
  function onFile(f?: File) {
    if (!f) return;
    if (f.size > 512 * 1024) { toast({ kind: "err", text: "CSV too large (max 512KB)." }); return; }
    const fr = new FileReader();
    fr.onload = () => {
      setText(String(fr.result ?? "").trim());
      toast({ kind: "ok", text: `Loaded ${f.name}.` });
    };
    fr.onerror = () => toast({ kind: "err", text: "Couldn't read that file." });
    fr.readAsText(f);
  }

  function download(name: string, body: string) {
    const url = URL.createObjectURL(new Blob([body], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  const templateCsv = [
    "source,destination,amount,asset,fromChain,toChain",
    "0x1111111111111111111111111111111111111111,0x2222222222222222222222222222222222222222,100,USDC,ethereum,arbitrum",
    "0x1111111111111111111111111111111111111111,0x3333333333333333333333333333333333333333,50,USDC,ethereum,base",
    "0x4444444444444444444444444444444444444444,0x5555555555555555555555555555555555555555,25,USDT,polygon,optimism",
  ].join("\n");

  const resultsCsv = () => [
    "source,destination,amount,asset,fromChain,toChain,status,txHash",
    ...rows.map((r) => [
      r.from, r.to, r.amount, r.symbol,
      assetChainById(r.fromChainId)?.name ?? r.fromChainId,
      assetChainById(r.toChainId)?.name ?? r.toChainId,
      r.state === "sent" ? "sent" : r.state === "error" ? `failed: ${(r.error ?? "").replace(/[",\n]/g, " ")}` : r.state,
      r.txHash ?? "",
    ].join(",")),
  ].join("\n");

  return (
    <div className="space-y-3">
      <div>
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <span className="label">Plan - one transfer per line ({rows.length}/{MAX_ROWS})</span>
          <div className="flex items-center gap-2 text-[11px]">
            <label className="cursor-pointer rounded-lg border border-acc/40 bg-acc/10 px-2 py-1 font-semibold text-acc transition hover:bg-acc/20">
              Upload CSV
              <input aria-label="Upload transfer matrix" type="file" accept=".csv,text/csv,text/plain" className="hidden" onChange={(e) => { onFile(e.target.files?.[0]); e.currentTarget.value = ""; }} />
            </label>
            <button onClick={() => download(`${FILE}-bulk-template.csv`, templateCsv)} className="text-mut transition hover:text-acc">template</button>
            {rows.length > 0 && <button onClick={() => download(`${FILE}-bulk-results.csv`, resultsCsv())} className="text-mut transition hover:text-acc">export</button>}
            {rows.length > 0 && <button onClick={() => setText("")} className="tap text-mut transition hover:text-danger">clear</button>}
          </div>
        </div>
        <textarea value={text} onChange={(e) => setText(e.target.value)} spellCheck={false}
          placeholder={"# sourceWallet, destWallet, amount, asset, fromChain, toChain\n0xSrc1…, 0xDst1…, 100, USDC, ethereum, arbitrum\n0xSrc1…, 0xDst2…, 50,  USDC, ethereum, base\n0xSrc2…, 0xDst3…, 25,  USDT, polygon,  optimism"}
          className="input min-h-[150px] w-full font-mono text-xs" />
        <div className="mt-1 text-[11px] text-mut">
          <span className="font-mono">source, destination, amount</span> - plus optional <span className="font-mono">asset, fromChain, toChain</span>
          {" "}(chain by name or id; defaults to the selectors above).
        </div>
        {errors.length > 0 && <ul className="mt-1.5 space-y-0.5 text-[11px] text-warn">{errors.slice(0, 4).map((e, i) => <li key={i}>· {e}</li>)}</ul>}
      </div>

      {groups.length > 0 && (
        <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-2.5 text-[11px]">
          <div className="flex items-center justify-between">
            <span className="text-mut">{rows.length} transfers from {groups.length} wallet{groups.length > 1 ? "s" : ""}</span>
            <span className="font-mono text-fg">{totalSent}/{rows.length} sent</span>
          </div>
        </div>
      )}

      {/* per source-wallet groups */}
      {groups.map((g) => {
        const isActive = !!address && g.wallet.toLowerCase() === address.toLowerCase();
        const done = doneFor(g);
        return (
          <div key={g.wallet} className={`rounded-lg border p-2.5 ${isActive ? "border-acc/40 bg-acc/[0.04]" : "border-white/[0.06] bg-white/[0.02]"}`}>
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-mono font-semibold text-fg">{shortAddr(g.wallet)}</span>
              <span className={isActive ? "text-acc" : "text-mut"}>
                {isActive ? "connected" : "connect to run"} · {done}/{g.idx.length} sent
              </span>
            </div>
            <div className="mt-1.5 space-y-0.5">
              {g.idx.map((i) => {
                const r = rows[i];
                return (
                  <div key={i} className="flex items-center gap-2 text-[11px]">
                    <span className="flex-1 truncate text-mut">
                      → <span className="font-mono text-fg">{shortAddr(r.to)}</span>
                      {" "}<span className="font-mono">{r.amount} {r.symbol}</span>
                      {" "}<span className="inline-flex items-center gap-1 align-middle text-mut">{(() => { const f = assetChainById(r.fromChainId), t = assetChainById(r.toChainId); return <>{f && <ChainIcon chain={f} size={12} />}{f?.name} → {t && <ChainIcon chain={t} size={12} />}{t?.name}</>; })()}</span>
                    </span>
                    <span className="w-16 shrink-0 text-right">
                      {r.state === "sent" ? <a href={lifiScanUrl(r.txHash!)} target="_blank" rel="noopener noreferrer" className="text-up hover:underline">sent ↗</a>
                        : r.state === "sending" ? <span className="text-acc">signing…</span>
                        : r.state === "quoting" ? <span className="text-mut">quoting…</span>
                        : r.state === "error" ? <span className="text-danger" title={r.error}>failed</span>
                        : <span className="text-mut">-</span>}
                    </span>
                  </div>
                );
              })}
            </div>
            {isActive && done < g.idx.length && (
              <button onClick={runActive} disabled={running} className="btn-primary mt-2 w-full py-1.5 text-xs">
                {running ? "Running…" : `Run this wallet's ${g.idx.length - done} transfer${g.idx.length - done > 1 ? "s" : ""}`}
              </button>
            )}
          </div>
        );
      })}

      {!isConnected ? <ConnectWallet />
        : groups.length > 0 && !activeGroup && (
          <p className="text-center text-[11px] text-warn">
            Connected as {shortAddr(address!)} - no rows for this wallet. Switch to one of the source wallets above.
          </p>
        )}
    </div>
  );
}
