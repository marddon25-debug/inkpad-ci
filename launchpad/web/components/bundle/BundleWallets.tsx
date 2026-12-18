"use client";
/**
 * Chain-agnostic editor for a multi-wallet bundle buy (up to 200 wallets): generated burner
 * wallets (keys downloadable) or pasted / CSV addresses, amounts as an even split, a random range
 * or per wallet, a live % of supply projection the chain panel supplies, the transaction plan
 * (legs in the launch tx + follow-up chunks, from the chain's measured capacity) and per-chunk
 * progress while it runs. It never signs anything: the chain panel owns quoting and sending.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { recipientBlockReason, solRecipientBlockReason } from "@/lib/recipientSafety";
import {
  MAX_BUNDLE_WALLETS, bundleCsv, describePlan, evenSplit, formatAmount, parseAmount, parseBundleList, planBundle,
  randomSplit, walletStatuses,
  type BundleCapacity, type BundleWallet, type ChunkProgress,
} from "@/lib/bundle/plan";

export interface BundleProjection {
  /** % of supply per wallet (same order as `wallets`), null while unpriced. */
  pct: (number | null)[];
  totalPct: number | null;
  /** Extra line under the totals (e.g. "Mcap after: 12.3 SUI"). */
  note?: string;
  /** Why the bundle cannot be priced or sent as it stands. */
  error?: string | null;
}

type Source = "burners" | "paste";
type Mode = "even" | "random" | "custom";

const seg = (on: boolean) =>
  `flex-1 rounded-md px-2 py-1 font-semibold transition ${on ? "bg-acc/15 text-acc" : "text-mut hover:text-fg"}`;

function download(name: string, body: string, type: string) {
  const url = URL.createObjectURL(new Blob([body], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

export function BundleWallets({
  chainLabel, native, decimals, isAddress, addressHint, caseSensitive, generate, secretLabel = "private key",
  capacity, maxWallets = MAX_BUNDLE_WALLETS, onChange, projection, progress, keysSaved, onKeysSaved,
  disabled, fileStem, defaultCount = 5,
}: {
  chainLabel: string;
  native: string;
  /** Decimals of the native amount each wallet spends. */
  decimals: number;
  isAddress: (a: string) => boolean;
  addressHint: string;
  caseSensitive?: boolean;
  /** Fresh burner wallet (address + secret), when this chain can generate one in the browser.
   *  Pass a STABLE function (module-level or useCallback). */
  generate?: (index: number) => { address: string; secret: string };
  secretLabel?: string;
  capacity: BundleCapacity;
  maxWallets?: number;
  /** Called with the wallets whenever the creator's input changes. */
  onChange: (wallets: BundleWallet[]) => void;
  projection?: BundleProjection | null;
  progress?: ChunkProgress[] | null;
  keysSaved: boolean;
  onKeysSaved: (v: boolean) => void;
  disabled?: boolean;
  fileStem: string;
  defaultCount?: number;
}) {
  const [source, setSource] = useState<Source>(generate ? "burners" : "paste");
  const [count, setCount] = useState(Math.min(defaultCount, maxWallets));
  const [burners, setBurners] = useState<{ address: string; secret: string }[]>([]);
  const [paste, setPaste] = useState("");
  const [mode, setMode] = useState<Mode>("even");
  const [total, setTotal] = useState("");
  const [rMin, setRMin] = useState("");
  const [rMax, setRMax] = useState("");
  const [seed, setSeed] = useState(() => Math.floor(Math.random() * 2 ** 31));
  const [custom, setCustom] = useState<string[]>([]);

  // Burners: keep the ones already generated (their keys may be saved), add or drop at the end.
  useEffect(() => {
    if (source !== "burners" || !generate) return;
    setBurners((prev) => {
      if (prev.length === count) return prev;
      if (prev.length > count) return prev.slice(0, count);
      const next = [...prev];
      while (next.length < count) next.push(generate(next.length));
      return next;
    });
  }, [source, count, generate]);
  // New keys appeared: the creator has not saved them yet.
  const burnerKey = burners.map((b) => b.address).join(",");
  const lastSaved = useRef("");
  useEffect(() => {
    if (source === "burners" && burnerKey && burnerKey !== lastSaved.current) onKeysSaved(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [burnerKey, source]);

  const parsed = useMemo(
    () => (source === "paste" ? parseBundleList(paste, isAddress, decimals, { max: maxWallets, caseSensitive, blocked: (a) => recipientBlockReason(a) ?? solRecipientBlockReason(a) }) : null),
    [source, paste, isAddress, decimals, maxWallets, caseSensitive],
  );
  // A CSV with amounts switches to per-wallet amounts, prefilled from the file.
  const csvAmounts = parsed?.rows.some((r) => r.amount !== null) ?? false;
  useEffect(() => {
    if (!parsed || !csvAmounts) return;
    setMode("custom");
    setCustom(parsed.rows.map((r) => (r.amount !== null ? formatAmount(r.amount, decimals, decimals) : "")));
  }, [parsed, csvAmounts, decimals]);

  const addresses: { address: string; secret?: string }[] = useMemo(
    () => (source === "burners" ? burners : (parsed?.rows ?? []).map((r) => ({ address: r.address }))),
    [source, burners, parsed],
  );
  const n = addresses.length;

  const { amounts, amountError } = useMemo((): { amounts: bigint[]; amountError: string | null } => {
    if (!n) return { amounts: [], amountError: null };
    if (mode === "even") {
      if (!total.trim()) return { amounts: Array(n).fill(0n), amountError: `Enter the total ${native} to spend.` };
      const t = parseAmount(total, decimals);
      if (t === null || t <= 0n) return { amounts: Array(n).fill(0n), amountError: `The total is not a ${native} amount.` };
      return { amounts: evenSplit(t, n), amountError: null };
    }
    if (mode === "random") {
      const lo = parseAmount(rMin, decimals);
      const hi = parseAmount(rMax, decimals);
      if (lo === null || hi === null || lo <= 0n || hi < lo) return { amounts: Array(n).fill(0n), amountError: `Enter a ${native} range with 0 < min <= max.` };
      return { amounts: randomSplit(n, lo, hi, seed), amountError: null };
    }
    const out: bigint[] = [];
    for (let i = 0; i < n; i++) {
      const v = parseAmount(custom[i] ?? "", decimals);
      if (v === null || v <= 0n) return { amounts: Array(n).fill(0n), amountError: `Wallet ${i + 1} needs a ${native} amount above zero.` };
      out.push(v);
    }
    return { amounts: out, amountError: null };
  }, [n, mode, total, rMin, rMax, seed, custom, decimals, native]);

  const wallets: BundleWallet[] = useMemo(
    () => (amountError ? [] : addresses.map((a, i) => ({ address: a.address, amount: amounts[i], ...(a.secret ? { secret: a.secret } : {}) }))),
    [addresses, amounts, amountError],
  );
  const sig = wallets.map((w) => `${w.address}:${w.amount}`).join("|");
  const lastSig = useRef<string | null>(null);
  useEffect(() => {
    if (lastSig.current === sig) return;
    lastSig.current = sig;
    onChange(wallets);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);

  const plan = useMemo(() => {
    try { return { p: planBundle(n, capacity), err: null as string | null }; } catch (e) { return { p: null, err: (e as Error).message }; }
  }, [n, capacity]);
  const totalSpend = amounts.reduce((a, b) => a + b, 0n);
  const status = progress ? walletStatuses(n, progress) : null;
  const hasSecrets = addresses.some((a) => a.secret);

  function saveKeys() {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const body = JSON.stringify({
      chain: chainLabel, createdAt: new Date().toISOString(), note: `Bundle wallets; each ${secretLabel} controls its wallet. Keep this file private.`,
      wallets: addresses.map((a, i) => ({ index: i + 1, address: a.address, secret: a.secret ?? null, amount: formatAmount(amounts[i] ?? 0n, decimals, decimals) })),
    }, null, 2);
    download(`bundle-wallets-${fileStem}-${stamp}.json`, body, "application/json");
    download(`bundle-wallets-${fileStem}-${stamp}.csv`, bundleCsv(wallets.length ? wallets : addresses.map((a) => ({ ...a, amount: 0n })), decimals, true), "text/csv");
    lastSaved.current = burnerKey;
    onKeysSaved(true);
  }

  return (
    <div className="space-y-3">
      {generate && (
        <div className="flex rounded-lg border border-white/[0.06] bg-white/[0.02] p-0.5 text-xs" role="group" aria-label="Bundle wallet source">
          <button type="button" disabled={disabled} className={seg(source === "burners")} aria-pressed={source === "burners"} onClick={() => setSource("burners")}>New burner wallets</button>
          <button type="button" disabled={disabled} className={seg(source === "paste")} aria-pressed={source === "paste"} onClick={() => setSource("paste")}>Paste / CSV</button>
        </div>
      )}

      {source === "burners" && generate ? (
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-mut">Wallets</span>
          <div className="flex min-w-0 items-center gap-2">
            <input type="range" min={1} max={maxWallets} value={count} disabled={disabled} onChange={(e) => setCount(Number(e.target.value))} className="w-36 min-w-0 shrink accent-acc" aria-label="Number of bundle wallets" />
            <input type="number" min={1} max={maxWallets} value={count} disabled={disabled}
              onChange={(e) => setCount(Math.max(1, Math.min(maxWallets, Math.floor(Number(e.target.value) || 1))))}
              className="input w-20 min-w-[5rem] py-0.5 text-right font-mono text-sm tabular-nums" aria-label="Bundle wallet count" />
          </div>
        </div>
      ) : (
        <div className="space-y-1">
          <textarea className="input h-28 w-full font-mono text-[11px]" spellCheck={false} disabled={disabled} value={paste} onChange={(e) => setPaste(e.target.value)}
            placeholder={`One wallet per line, up to ${maxWallets}:\n${addressHint}\n${addressHint},0.5   (address,amount - CSV works)`} aria-label="Bundle wallets, one per line" />
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-mut">
            <label className="cursor-pointer text-acc hover:underline">
              Import CSV
              <input type="file" accept=".csv,.txt,text/csv,text/plain" className="hidden" disabled={disabled}
                onChange={async (e) => { const f = e.target.files?.[0]; if (f) setPaste(await f.text()); e.target.value = ""; }} />
            </label>
            <span>{parsed?.rows.length ?? 0} wallets{parsed?.duplicates ? ` · ${parsed.duplicates} duplicates dropped` : ""}</span>
          </div>
          {parsed?.errors.slice(0, 4).map((e) => <p key={e} className="text-[11px] text-warn">{e}</p>)}
        </div>
      )}

      <div className="flex rounded-lg border border-white/[0.06] bg-white/[0.02] p-0.5 text-xs" role="group" aria-label="How to split the amounts">
        {([["even", "Even split"], ["random", "Random range"], ["custom", "Per wallet"]] as const).map(([v, l]) => (
          <button key={v} type="button" disabled={disabled} className={seg(mode === v)} aria-pressed={mode === v} onClick={() => setMode(v)}>{l}</button>
        ))}
      </div>
      {mode === "even" && (
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-mut">Total across all wallets</span>
          <div className="flex items-center gap-2">
            <input inputMode="decimal" value={total} disabled={disabled} onChange={(e) => setTotal(e.target.value)} placeholder="0.0" className="input w-28 text-right" aria-label={`Total bundle amount in ${native}`} />
            <span className="text-sm text-mut">{native}</span>
          </div>
        </div>
      )}
      {mode === "random" && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm text-mut">Each wallet</span>
          <div className="flex items-center gap-1.5">
            <input inputMode="decimal" value={rMin} disabled={disabled} onChange={(e) => setRMin(e.target.value)} placeholder="min" className="input w-20 text-right" aria-label={`Minimum per wallet in ${native}`} />
            <span className="text-mut">-</span>
            <input inputMode="decimal" value={rMax} disabled={disabled} onChange={(e) => setRMax(e.target.value)} placeholder="max" className="input w-20 text-right" aria-label={`Maximum per wallet in ${native}`} />
            <span className="text-sm text-mut">{native}</span>
            <button type="button" disabled={disabled} className="chip text-acc" onClick={() => setSeed(Math.floor(Math.random() * 2 ** 31))} title="Draw new random amounts">Re-roll</button>
          </div>
        </div>
      )}
      {amountError && n > 0 && <p className="text-[11px] text-warn">{amountError}</p>}

      {n > 0 && (
        <div className={`rounded-lg border p-2.5 ${hasSecrets ? "border-warn/30 bg-warn/[0.05]" : "border-white/[0.06] bg-white/[0.02]"}`}>
          <div className="flex items-center justify-between gap-2">
            <span className={`label ${hasSecrets ? "text-warn" : ""}`}>{n} wallet{n === 1 ? "" : "s"}</span>
            <button type="button" onClick={saveKeys} className="chip border-acc/40 text-acc transition hover:bg-acc/10">
              {hasSecrets ? "Download keys" : "Download list"}
            </button>
          </div>
          <div className="mt-1.5 max-h-52 space-y-0.5 overflow-y-auto pr-1">
            {addresses.map((a, i) => {
              const s = status?.[i];
              return (
                <div key={`${a.address}-${i}`} className="flex items-center gap-2 font-mono text-[10px] text-mut">
                  <span className="w-7 shrink-0 text-right opacity-60">{i + 1}</span>
                  <span className="truncate" title={a.address}>{a.address.slice(0, 10)}…{a.address.slice(-6)}</span>
                  {mode === "custom" ? (
                    <input inputMode="decimal" value={custom[i] ?? ""} placeholder="0.0" disabled={disabled}
                      onChange={(e) => setCustom((prev) => { const c = [...prev]; c[i] = e.target.value; return c; })}
                      className="input ml-auto w-20 py-0.5 text-right text-[10px]" aria-label={`Wallet ${i + 1} amount in ${native}`} />
                  ) : (
                    <span className="ml-auto">{amounts[i] ? formatAmount(amounts[i], decimals, 4) : "-"}</span>
                  )}
                  <span className="w-14 text-right text-acc">{projection?.pct[i] != null ? `${projection.pct[i]!.toFixed(3)}%` : ""}</span>
                  {s && (
                    <span className={`w-14 text-right ${s === "filled" ? "text-acc" : s === "failed" ? "text-warn" : "opacity-60"}`}>
                      {s === "filled" ? "filled" : s === "failed" ? "failed" : s === "not-sent" ? "not sent" : "…"}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
          {hasSecrets && (
            <label className="mt-2 flex items-start gap-1.5 text-[11px] text-warn">
              <input type="checkbox" checked={keysSaved} onChange={(e) => onKeysSaved(e.target.checked)} className="mt-0.5 accent-warn" />
              <span>I&apos;ve saved these {secretLabel}s - without them these wallets&apos; tokens are unrecoverable.</span>
            </label>
          )}
        </div>
      )}

      {n > 0 && (
        <div className="grid grid-cols-3 gap-2 rounded-lg border border-acc/20 bg-acc/[0.04] p-2.5 text-center">
          <div><div className="label">Wallets</div><div className="num text-sm font-bold">{n}</div></div>
          <div><div className="label">Spend</div><div className="num text-sm font-bold">{formatAmount(totalSpend, decimals, 4)} {native}</div></div>
          <div><div className="label">% of supply</div><div className="num text-sm font-bold text-acc">{projection?.totalPct != null ? `${projection.totalPct.toFixed(2)}%` : "-"}</div></div>
          {projection?.note && <p className="col-span-3 text-[11px] text-mut">{projection.note}</p>}
          {projection?.error && <p className="col-span-3 text-[11px] text-warn">{projection.error}</p>}
          <p className="col-span-3 text-[11px] text-mut">
            {plan.p ? `${chainLabel}: ${describePlan(plan.p)}.` : plan.err}
            {plan.p && plan.p.chunks.length > 0 && " Each follow-up is re-quoted right before you sign it; if one fails, nothing after it is sent."}
          </p>
        </div>
      )}

      {progress && progress.length > 0 && (
        <ol className="space-y-1 rounded-lg border border-white/[0.06] bg-white/[0.02] p-2.5 text-[11px]" aria-label="Bundle progress">
          {progress.map((c) => (
            <li key={c.index} className="flex flex-wrap items-center gap-2">
              <span className={`w-2 h-2 shrink-0 rounded-full ${c.status === "done" ? "bg-acc" : c.status === "failed" ? "bg-warn" : c.status === "not-sent" ? "bg-white/20" : "bg-white/50 animate-pulse"}`} />
              <span className="font-semibold">{c.label}</span>
              <span className="text-mut">wallets {c.wallets[0] + 1}-{c.wallets[c.wallets.length - 1] + 1}</span>
              <span className="ml-auto text-mut">{c.status === "not-sent" ? "not sent" : c.status}</span>
              {c.tx && <span className="font-mono text-mut" title={c.tx}>{c.tx.slice(0, 8)}…</span>}
              {c.error && <span className="basis-full text-warn">{c.error}</span>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
