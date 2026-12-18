"use client";
// /revoke: every approval a wallet has given, on every chain UniPad lists, with a way to take each one back.
// Connect a wallet or paste any address (read-only). Each chain is scanned on its own and says how far the scan went:
// full history, a recent part, a quick check, or not scanned. A chain that was not scanned never reads as clean.
// No UniPad fee on a revoke: the wallet pays the network fee only.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { address as solAddress } from "@solana/kit";
import { formatUnits, isAddress, parseUnits, type Address } from "viem";
import { ExternalLink, Refresh, Search, ShieldCheck } from "@/components/icons";
import { SolConnectList } from "@/components/sol/SolWallet";
import { ChainPicker, chainIcon } from "@/components/solarc/ChainPicker";
import { Field, Panel, Problem, short } from "@/components/solarc/ui";
import { EvmConnect, errText, useEvm } from "@/components/tools/kit";
import { txLink, type BulkChain } from "@/lib/bulk/chains";
import { editRow, manualCheck, revokeRows, scanChain, sortRows, withAmount, type ChainScan, type Coverage, type Row } from "@/lib/client/revoke";
import { solDelegates, solRevoke } from "@/lib/client/revokeSol";
import { fmtAmount, fmtDate, fmtUsd, timeAgo } from "@/lib/format";
import type { SolDelegate } from "@/lib/revoke/sol";
import { REVOKE_CHAINS } from "@/lib/revoke/sources";
import { useSolanaWallet } from "@/lib/sol/wallet";

const WALLET_CHAIN = "solana:mainnet";
/** Rows drawn per chain at a time: a wallet can hold thousands of spam-token approvals. */
const PAGE = 50;
type ChainState = { state: "scanning"; text: string } | { state: "done"; scan: ChainScan };
type Note = { tone: "ok" | "bad"; text: string; hash?: string };
const chainOf = (key: string) => REVOKE_CHAINS.find((c) => c.key === key)!;
const isSol = (a: string) => { try { solAddress(a); return a.length >= 32; } catch { return false; } };

const KIND: Record<Row["kind"], string> = { erc20: "Token", "nft-all": "All NFTs", "nft-one": "One NFT", permit2: "Permit2" };

/** What the spender may take, in words and numbers. */
function amountText(r: Row): string {
  if (r.kind === "nft-all") return "Every NFT in this collection";
  if (r.kind === "nft-one") return `NFT #${r.tokenId!.length > 12 ? `${r.tokenId!.slice(0, 6)}…` : r.tokenId}`;
  if (r.unlimited) return "Unlimited";
  if (r.amount == null || r.decimals == null) return "-";
  return fmtAmount(Number(formatUnits(r.amount, r.decimals)));
}
function coverageChip(cv: Coverage) {
  if (cv.kind === "full") return <span className="chip-ok">Full history</span>;
  if (cv.kind === "partial") return <span className="chip-warn" title={`Scanned from block ${cv.fromBlock.toLocaleString("en-US")}`}>Since {cv.fromTime ? fmtDate(cv.fromTime) : `block ${cv.fromBlock.toLocaleString("en-US")}`} only</span>;
  return <span className="chip-warn">Quick check only</span>;
}
/** Why a chain got no log scan, in plain words. */
function whyNot(cv: Extract<Coverage, { kind: "quick" }>): string {
  if (cv.why === "needs-key") return "Not scanned: needs an explorer key.";
  if (cv.why === "failed") return `Not scanned: the history source did not answer${cv.error ? ` (${cv.error.slice(0, 90)})` : ""}. Try again.`;
  return "Not scanned: no history source for this chain.";
}

function RowCard({ r, c, picked, onPick, canAct, busy, onRevoke, onEdit }: {
  r: Row; c: BulkChain; picked: boolean; onPick: (on: boolean) => void; canAct: boolean; busy: string | null;
  onRevoke: () => void; onEdit: (amount: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [next, setNext] = useState("");
  const editable = (r.kind === "erc20" || r.kind === "permit2") && r.decimals != null;
  // the form closes once the chain shows the new amount
  useEffect(() => { setEditing(false); setNext(""); }, [r.amount]);
  return (
    <li className={"rounded-xl border p-3 " + (r.label?.tone === "danger" || r.spenderIsWallet ? "border-danger/40 bg-danger/[0.04]" : "border-white/[0.08] bg-white/[0.02]")} data-revoke-row={r.id}>
      <div className="flex items-start gap-3">
        <input type="checkbox" className="mt-1 h-4 w-4 shrink-0 accent-pink-500" checked={picked} disabled={!canAct || !!busy} onChange={(e) => onPick(e.target.checked)} aria-label={`Select ${r.symbol ?? "token"} approval`} />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <a className="text-[14px] font-semibold text-fg hover:underline" href={`${c.explorer}/address/${r.token}`} target="_blank" rel="noreferrer" title={r.token}>{r.symbol ?? short(r.token)}</a>
            <span className="chip-mut">{KIND[r.kind]}</span>
            {r.unlimited && r.kind !== "nft-one" && <span className="chip-warn">Unlimited</span>}
            {r.origin !== "scan" && <span className="chip-mut">{r.origin === "manual" ? "Manual check" : "Quick check"}</span>}
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
            <span className="text-mut">Spender</span>
            <a className="num text-fg hover:underline" href={`${c.explorer}/address/${r.spender}`} target="_blank" rel="noreferrer" title={r.spender}>{short(r.spender)}</a>
            {r.label && <span className={r.label.tone === "danger" ? "chip-bad" : r.label.tone === "unipad" ? "chip-ok" : "chip-mut"}>{r.label.name}</span>}
            {r.spenderIsWallet && <span className="chip-bad" title="The spender is a plain wallet, not a contract. Scams often ask for this.">Plain wallet</span>}
          </div>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-[12px] sm:grid-cols-3">
            <div><dt className="text-mut">May take</dt><dd className="num text-fg">{amountText(r)}</dd></div>
            <div><dt className="text-mut">At risk now</dt><dd className="num text-fg" title={r.risk == null ? "No price or balance for this token, so the value is unknown" : undefined}>{fmtUsd(r.risk)}</dd></div>
            <div className="col-span-2 sm:col-span-1"><dt className="text-mut">Granted</dt><dd className="text-fg">
              {r.tx ? <a className="hover:underline" href={txLink(c, r.tx)} target="_blank" rel="noreferrer">{r.time ? `${fmtDate(r.time)} (${timeAgo(r.time)})` : `block ${r.block.toLocaleString("en-US")}`} <ExternalLink size={11} className="inline" /></a> : "-"}
              {r.expiration ? <span className="text-mut"> · {r.expiration > 4_102_444_800 ? "no end date" : `ends ${fmtDate(r.expiration)}`}</span> : null}
            </dd></div>
          </dl>
          {editing && (
            <div className="flex flex-wrap items-end gap-2 pt-1">
              <label className="min-w-0 flex-1 text-[12px] text-mut">New allowance ({r.symbol ?? "tokens"})
                <input className="input mt-1 font-mono text-[13px]" inputMode="decimal" value={next} onChange={(e) => setNext(e.target.value)} placeholder="lower than now" />
              </label>
              <button type="button" className="btn-primary btn-sm" disabled={!!busy || !next.trim()} onClick={() => onEdit(next)}>Save</button>
              <button type="button" className="btn-ghost btn-sm" onClick={() => setEditing(false)}>Cancel</button>
            </div>
          )}
          {busy && <p className="text-[12px] text-mut" role="status">{busy}</p>}
        </div>
      </div>
      <div className="mt-2 flex flex-wrap justify-end gap-2">
        {editable && !editing && <button type="button" className="btn-ghost btn-sm" disabled={!canAct || !!busy} onClick={() => setEditing(true)}>Edit allowance</button>}
        <button type="button" className="btn-danger btn-sm" disabled={!canAct || !!busy} onClick={onRevoke}>{busy ? "Working…" : "Revoke"}</button>
      </div>
    </li>
  );
}

export function RevokeApp() {
  const evm = useEvm();
  const sol = useSolanaWallet(WALLET_CHAIN);
  const [input, setInput] = useState("");
  const [owner, setOwner] = useState<Address | null>(null);
  const [chains, setChains] = useState<Record<string, ChainState>>({});
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<Record<string, string>>({}); // row id → what is happening
  const [notes, setNotes] = useState<Record<string, Note[]>>({}); // chain key → results of sends
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<"all" | "unlimited" | "flagged">("all");
  const [shown, setShown] = useState<Record<string, number>>({}); // chain key → rows drawn (50 at a time)
  const run = useRef(0);
  // Solana
  const [solOwner, setSolOwner] = useState<string | null>(null);
  const [solState, setSolState] = useState<{ state: "idle" } | { state: "scanning" } | { state: "failed"; error: string } | { state: "done"; list: SolDelegate[] }>({ state: "idle" });
  const [solBusy, setSolBusy] = useState(false);
  const [solNote, setSolNote] = useState<Note | null>(null);
  // manual check
  const [mKey, setMKey] = useState("bas");
  const [mToken, setMToken] = useState("");
  const [mSpender, setMSpender] = useState("");
  const [mBusy, setMBusy] = useState(false);
  const [mSay, setMSay] = useState("");

  const connected = evm.evm?.address ?? null;
  const canAct = !!connected && !!owner && connected.toLowerCase() === owner.toLowerCase();

  const scanOne = useCallback(async (c: BulkChain, who: Address, id: number) => {
    setChains((m) => ({ ...m, [c.key]: { state: "scanning", text: "starting" } }));
    // scanChain reports what it could not do in its result; should it ever throw, the chain is "not scanned", not stuck
    const scan = await scanChain(c, who, (text) => { if (run.current === id) setChains((m) => (m[c.key]?.state === "scanning" ? { ...m, [c.key]: { state: "scanning", text } } : m)); })
      .catch((e): ChainScan => ({ key: c.key, rows: [], unchecked: 0, candidates: 0, truncated: false, coverage: { kind: "quick", tokens: 0, spenders: 0, why: "failed", error: errText(e) } }));
    if (run.current === id) setChains((m) => ({ ...m, [c.key]: { state: "done", scan } }));
  }, []);
  const scanAll = useCallback(async (who: Address) => {
    const id = ++run.current;
    setOwner(who); setPicked({}); setNotes({}); setBusy({}); setShown({}); setError("");
    setChains(Object.fromEntries(REVOKE_CHAINS.map((c) => [c.key, { state: "scanning", text: "queued" } as ChainState])));
    // every chain at once, eight in flight (each chain talks to its own endpoint)
    const queue = [...REVOKE_CHAINS];
    await Promise.all(Array.from({ length: 8 }, async () => { for (let c = queue.shift(); c; c = queue.shift()) { if (run.current !== id) return; await scanOne(c, who, id); } }));
  }, [scanOne]);
  const scanSol = useCallback(async (who: string) => {
    setSolOwner(who); setSolState({ state: "scanning" }); setSolNote(null);
    try { setSolState({ state: "done", list: await solDelegates(who) }); } catch (e) { setSolState({ state: "failed", error: errText(e) }); }
  }, []);

  // a wallet that connects is scanned straight away
  useEffect(() => { if (connected) { setInput(connected); void scanAll(connected); } }, [connected, scanAll]);
  useEffect(() => { if (sol.address) void scanSol(sol.address); }, [sol.address, scanSol]);

  const go = () => {
    const a = input.trim();
    setError("");
    if (isAddress(a)) void scanAll(a as Address);
    else if (isSol(a)) void scanSol(a);
    else setError("Paste a wallet address: 0x… for EVM chains, or a Solana address.");
  };

  const done = useMemo(() => Object.values(chains).flatMap((s) => (s.state === "done" ? [s.scan] : [])), [chains]);
  const scanning = Object.values(chains).filter((s) => s.state === "scanning").length;
  const allRows = done.flatMap((s) => s.rows);
  const knownRisk = allRows.reduce((t, r) => t + (r.risk ?? 0), 0);
  const unknownRisk = allRows.filter((r) => r.risk == null).length;
  const show = (r: Row) => filter === "all" || (filter === "unlimited" ? r.unlimited : r.label?.tone === "danger" || !!r.spenderIsWallet);
  const withRows = done.filter((s) => s.rows.length).sort((a, b) => b.rows.reduce((t, r) => t + (r.risk ?? 0), 0) - a.rows.reduce((t, r) => t + (r.risk ?? 0), 0) || b.rows.length - a.rows.length);
  // "clean" is only ever said about a chain whose log scan ran in full and whose every candidate was read
  const clean = done.filter((s) => !s.rows.length && s.coverage.kind === "full" && !s.unchecked && !s.truncated);
  const notClean = done.filter((s) => !s.rows.length && !clean.includes(s));

  const patch = (key: string, f: (s: ChainScan) => ChainScan) => setChains((m) => { const cur = m[key]; return cur?.state === "done" ? { ...m, [key]: { state: "done", scan: f(cur.scan) } } : m; });
  const say = (key: string, n: Note) => setNotes((m) => ({ ...m, [key]: [...(m[key] ?? []), n].slice(-6) }));

  const revoke = async (key: string, rows: Row[]) => {
    if (!evm.evm || !rows.length) return;
    const c = chainOf(key);
    const step = (t: string) => setBusy((b) => ({ ...b, ...Object.fromEntries(rows.map((r) => [r.id + key, t])) }));
    step("starting");
    try {
      const out = await revokeRows(evm.evm.info, evm.evm.address, c, rows, step);
      const gone = new Set(out.gone);
      // off the list only when the chain itself now says the approval is gone
      patch(key, (s) => ({ ...s, rows: sortRows(s.rows.filter((r) => !gone.has(r.id)).map((r) => { const ch = out.changed.find((x) => x.id === r.id); return ch ? withAmount(r, ch) : r; })) }));
      setPicked((p) => Object.fromEntries(Object.entries(p).filter(([k]) => ![...gone].some((id) => k === id + key))));
      const hash = out.results.find((r) => r.ok && r.hash)?.hash;
      if (gone.size) say(key, { tone: "ok", text: `${gone.size} approval${gone.size === 1 ? "" : "s"} revoked on ${c.name}${out.plan.mode === "wallet-batch" ? " in one batch" : ""}.`, hash });
      const sentNotGone = out.results.filter((r) => r.ok).flatMap((r) => r.ids).filter((id) => !gone.has(id)).length;
      if (sentNotGone) say(key, { tone: "bad", text: `${sentNotGone} transaction${sentNotGone === 1 ? "" : "s"} confirmed, but ${c.name} still shows the approval${out.unchecked ? " (the check could not be read)" : ""}. Scan again in a minute.`, hash });
      for (const f of out.results.filter((r) => !r.ok)) say(key, { tone: "bad", text: `Not revoked: ${f.error ?? "the transaction failed"}`, hash: f.hash });
    } catch (e) { say(key, { tone: "bad", text: errText(e) }); }
    setBusy((b) => Object.fromEntries(Object.entries(b).filter(([k]) => !rows.some((r) => r.id + key === k))));
  };
  const edit = async (key: string, r: Row, amount: string) => {
    if (!evm.evm) return;
    const c = chainOf(key);
    const step = (t: string) => setBusy((b) => ({ ...b, [r.id + key]: t }));
    try {
      let next: bigint;
      try { next = parseUnits(amount.trim().replace(/,/g, ""), r.decimals!); } catch { throw new Error("Enter the new allowance as a number."); }
      step("starting");
      const out = await editRow(evm.evm.info, evm.evm.address, c, r, next, step);
      const ch = out.changed.find((x) => x.id === r.id);
      const gone = out.gone.includes(r.id);
      patch(key, (s) => ({ ...s, rows: s.rows.filter((x) => !(gone && x.id === r.id)).map((x) => (ch && x.id === r.id ? withAmount(x, ch) : x)) }));
      const hash = [...out.results].reverse().find((x) => x.ok && x.hash)?.hash;
      const bad = out.results.find((x) => !x.ok);
      if (ch && !bad) say(key, { tone: "ok", text: `Allowance lowered to ${fmtAmount(Number(formatUnits(ch.amount ?? 0n, r.decimals!)), r.symbol ?? undefined)}.`, hash });
      else if (gone) say(key, { tone: "bad", text: `The allowance is now zero: the reset landed but the new amount did not${bad?.error ? ` (${bad.error})` : ""}.`, hash });
      else say(key, { tone: "bad", text: `Not changed: ${bad?.error ?? `${c.name} still shows the old allowance. Scan again in a minute.`}`, hash: bad?.hash });
    } catch (e) { say(key, { tone: "bad", text: errText(e) }); }
    setBusy((b) => Object.fromEntries(Object.entries(b).filter(([k]) => k !== r.id + key)));
  };

  const manual = async () => {
    setMBusy(true); setMSay(""); setError("");
    try {
      if (!owner) throw new Error("Scan a wallet first: connect one or paste its address above.");
      if (!isAddress(mToken.trim())) throw new Error("Paste the token's address (0x…).");
      if (mSpender.trim() && !isAddress(mSpender.trim())) throw new Error("The spender must be an address (0x…), or leave it empty.");
      const c = chainOf(mKey);
      if (chains[mKey]?.state !== "done") throw new Error(`${c.name} is still being scanned. Try again in a moment.`);
      const res = await manualCheck(c, owner, mToken.trim() as Address, mSpender.trim() ? (mSpender.trim() as Address) : null);
      if (res.rows.length) patch(mKey, (s) => ({ ...s, rows: sortRows([...s.rows.filter((r) => !res.rows.some((n) => n.id === r.id)), ...res.rows]) }));
      setMSay(res.unchecked ? `${res.unchecked} of ${res.checked} checks could not be read on ${c.name}. Try again.`
        : res.rows.length ? `Found ${res.rows.length} live approval${res.rows.length === 1 ? "" : "s"}: listed under ${c.name}.`
        : mSpender.trim() ? `No live approval for that token and spender on ${c.name}.` : `No live approval of that token to the ${res.checked} well-known spender checks on ${c.name}. Other spenders were not checked.`);
    } catch (e) { setError(errText(e)); } finally { setMBusy(false); }
  };

  const revokeSol = async (list: SolDelegate[]) => {
    setSolBusy(true); setSolNote(null);
    try {
      const sigs = await solRevoke(sol.capture(), WALLET_CHAIN, list);
      // the list is re-read from the chain: a delegation leaves it only when Solana says it is gone
      const after = await solDelegates(sol.address!);
      setSolState({ state: "done", list: after });
      const still = list.filter((d) => after.some((x) => x.account === d.account)).length;
      setSolNote(still ? { tone: "bad", text: `${still} delegation${still === 1 ? "" : "s"} still show on Solana. Scan again in a minute.`, hash: sigs[0] } : { tone: "ok", text: `${list.length} delegation${list.length === 1 ? "" : "s"} revoked on Solana.`, hash: sigs[0] });
    } catch (e) { setSolNote({ tone: "bad", text: `Not revoked: ${errText(e)}` }); } finally { setSolBusy(false); }
  };
  const solCanAct = !!sol.address && sol.address === solOwner;

  return (
    <div className="mx-auto w-full max-w-4xl space-y-5">
      <section className="card relative overflow-hidden p-4 sm:p-6">
        <div aria-hidden className="pointer-events-none absolute -right-16 -top-20 h-48 w-48 rounded-full bg-acc/15 blur-3xl" />
        <div className="relative space-y-4">
          <div className="flex items-start gap-3">
            <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-[#8b5cf6]/30 to-[#6366f1]/10 text-[#c4b5fd] ring-1 ring-inset ring-[#8b5cf6]/30"><ShieldCheck size={24} /></span>
            <div className="min-w-0">
              <h1 className="font-display text-[26px] font-extrabold leading-tight tracking-tight sm:text-3xl">Revoke approvals</h1>
              <p className="mt-1 text-[14px] leading-snug text-mut">See every contract that may spend your tokens or NFTs, on {REVOKE_CHAINS.length} EVM chains and Solana at once, and take the permission back. Free: you pay the network fee only.</p>
            </div>
          </div>
          <EvmConnect state={evm} onError={setError} />
          <div className="flex flex-col gap-2 sm:flex-row">
            <label className="relative block min-w-0 flex-1">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-mut" />
              <input className="input pl-8 font-mono text-[13px]" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") go(); }} placeholder="Or paste any address to look (read-only)" aria-label="Wallet address" />
            </label>
            <button type="button" className="btn-primary" disabled={!input.trim()} onClick={go}>{scanning ? "Scanning…" : "Scan all chains"}</button>
          </div>
          {owner && !canAct && <p className="text-[12px] text-mut">Read-only: connect the wallet {short(owner)} to revoke.</p>}
          <Problem text={error} />
        </div>
      </section>

      {owner && (
        <section className="card space-y-3 p-4 sm:p-5" aria-label="Summary">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="tile"><div className="label">Approvals</div><div className="num text-[18px] font-semibold text-fg">{allRows.length}</div></div>
            <div className="tile"><div className="label">At risk now</div><div className="num text-[18px] font-semibold text-fg">{allRows.some((r) => r.risk != null) ? fmtUsd(knownRisk) : "-"}</div>{unknownRisk > 0 && <div className="text-[11px] text-mut">+ {unknownRisk} with no price</div>}</div>
            <div className="tile"><div className="label">Scanned in full</div><div className="num text-[18px] font-semibold text-fg">{done.filter((s) => s.coverage.kind === "full").length} of {REVOKE_CHAINS.length}</div></div>
            <div className="tile"><div className="label">{scanning ? "Still scanning" : "Not fully scanned"}</div><div className="num text-[18px] font-semibold text-fg">{scanning || done.filter((s) => s.coverage.kind !== "full").length}</div></div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {([["all", "All"], ["unlimited", "Unlimited"], ["flagged", "Flagged"]] as const).map(([k, t]) => (
              <button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)} className={"rounded-full border px-3 py-1.5 text-[12px] font-medium transition " + (filter === k ? "border-acc/50 bg-acc/15 text-fg" : "border-white/[0.08] text-mut hover:text-fg")}>{t}</button>
            ))}
            <button type="button" className="btn-ghost btn-sm ml-auto" disabled={!!scanning} onClick={() => void scanAll(owner)}><Refresh size={13} />Scan again</button>
          </div>
          {scanning > 0 && (
            <ul className="flex flex-wrap gap-1.5" aria-label="Chains being scanned">
              {REVOKE_CHAINS.filter((c) => chains[c.key]?.state === "scanning").map((c) => <li key={c.key} className="chip-mut normal-case">{c.name}: {(chains[c.key] as { text: string }).text}</li>)}
            </ul>
          )}
        </section>
      )}

      {withRows.map((s) => {
        const c = chainOf(s.key);
        const rows = s.rows.filter(show);
        const sel = s.rows.filter((r) => picked[r.id + s.key]);
        return (
          <section key={s.key} className="card space-y-3 p-4 sm:p-5" data-revoke-chain={s.key}>
            <header className="flex flex-wrap items-center gap-2">
              {chainIcon(c, 20)}<h2 className="text-[16px] font-semibold text-fg">{c.name}</h2>
              <span className="num text-[13px] text-mut">{s.rows.length}</span>
              {coverageChip(s.coverage)}
              <button type="button" className="btn-danger btn-sm ml-auto" disabled={!canAct || !sel.length || sel.some((r) => busy[r.id + s.key])} onClick={() => void revoke(s.key, sel)}>Revoke selected{sel.length ? ` (${sel.length})` : ""}</button>
            </header>
            {s.coverage.kind === "quick" && <p className="text-[12px] text-warn">{whyNot(s.coverage)} Only {s.coverage.tokens} popular tokens were checked against {s.coverage.spenders} well-known spenders, so other approvals may exist. Use the manual check below for a specific token.</p>}
            {s.coverage.kind === "partial" && <p className="text-[12px] text-warn">Only the newest part of {c.name}&apos;s history could be read in one visit. Older approvals are not shown: use the manual check below for a specific token.</p>}
            {(s.unchecked > 0 || s.truncated) && <p className="text-[12px] text-warn">{s.unchecked > 0 ? `${s.unchecked} possible approval${s.unchecked === 1 ? "" : "s"} could not be checked (the chain did not answer). ` : ""}{s.truncated ? `This wallet has ${s.candidates.toLocaleString("en-US")} past approvals here; only the newest were checked. ` : ""}Scan again to retry.</p>}
            {canAct && rows.length > 1 && <button type="button" className="text-[12px] text-acc underline" onClick={() => setPicked((p) => ({ ...p, ...Object.fromEntries(rows.map((r) => [r.id + s.key, sel.length !== s.rows.length])) }))}>{sel.length === s.rows.length ? "Clear selection" : "Select all"}</button>}
            <ul className="space-y-2">
              {rows.slice(0, shown[s.key] ?? PAGE).map((r) => (
                <RowCard key={r.id} r={r} c={c} canAct={canAct} busy={busy[r.id + s.key] ?? null} picked={!!picked[r.id + s.key]}
                  onPick={(on) => setPicked((p) => ({ ...p, [r.id + s.key]: on }))} onRevoke={() => void revoke(s.key, [r])} onEdit={(a) => void edit(s.key, r, a)} />
              ))}
            </ul>
            {rows.length > (shown[s.key] ?? PAGE) && <button type="button" className="btn-ghost w-full" onClick={() => setShown((m) => ({ ...m, [s.key]: (m[s.key] ?? PAGE) + PAGE }))}>Show {Math.min(PAGE, rows.length - (shown[s.key] ?? PAGE))} more ({(rows.length - (shown[s.key] ?? PAGE)).toLocaleString("en-US")} left)</button>}
            {!rows.length && <p className="text-[13px] text-mut">Nothing here matches this filter.</p>}
            {(notes[s.key] ?? []).map((n, i) => (
              <p key={i} role="status" className={"rounded-lg border px-3 py-2 text-[13px] " + (n.tone === "ok" ? "border-up/30 bg-up/[0.06] text-up" : "border-danger/30 bg-danger/[0.06] text-danger")}>
                {n.text}{n.hash ? <> <a className="underline" href={txLink(c, n.hash)} target="_blank" rel="noreferrer">View transaction ↗</a></> : null}
              </p>
            ))}
          </section>
        );
      })}

      {owner && (clean.length > 0 || notClean.length > 0) && (
        <section className="card space-y-3 p-4 sm:p-5" aria-label="Chains with nothing listed">
          {clean.length > 0 && (
            <div>
              <h2 className="text-[14px] font-semibold text-fg">No approvals found ({clean.length})</h2>
              <p className="mt-1 text-[13px] leading-relaxed text-mut">Full history read, nothing live: {clean.map((s) => chainOf(s.key).name).join(", ")}.</p>
            </div>
          )}
          {notClean.length > 0 && (
            <div>
              <h2 className="text-[14px] font-semibold text-warn">Not fully scanned ({notClean.length})</h2>
              <ul className="mt-1 space-y-1 text-[13px] text-mut">
                {notClean.map((s) => {
                  const c = chainOf(s.key), cv = s.coverage;
                  return (
                    <li key={s.key} data-revoke-unscanned={s.key}><span className="font-medium text-fg">{c.name}:</span>{" "}
                      {cv.kind === "quick" ? `${whyNot(cv)}${cv.tokens ? ` Quick check of ${cv.tokens} popular token${cv.tokens === 1 ? "" : "s"} against ${cv.spenders} well-known spenders found nothing; other approvals may exist.` : ""}`
                        : cv.kind === "partial" ? `Only history since ${cv.fromTime ? fmtDate(cv.fromTime) : `block ${cv.fromBlock.toLocaleString("en-US")}`} was read; nothing live in that part.`
                        : ""}
                      {s.unchecked > 0 ? ` ${s.unchecked} possible approval${s.unchecked === 1 ? "" : "s"} could not be checked.` : ""}{s.truncated ? " Too many past approvals to check in one visit." : ""}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </section>
      )}

      <Panel title="Check one token by hand" sub="Works on every chain, also the ones that cannot be scanned. Leave the spender empty to test the token against the well-known spenders.">
        <ChainPicker label="Chain" value={mKey} onChange={setMKey} chains={REVOKE_CHAINS} />
        <Field label="Token address"><input className="input font-mono text-[13px]" value={mToken} onChange={(e) => setMToken(e.target.value)} placeholder="0x…" /></Field>
        <Field label="Spender (optional)"><input className="input font-mono text-[13px]" value={mSpender} onChange={(e) => setMSpender(e.target.value)} placeholder="0x… the contract you approved" /></Field>
        <button type="button" className="btn-ghost w-full" disabled={mBusy || !mToken.trim()} onClick={() => void manual()}>{mBusy ? "Checking…" : "Check"}</button>
        {mSay && <p className="text-[13px] text-mut" role="status">{mSay}</p>}
      </Panel>

      <Panel title="Solana" sub="On Solana a token account can name one delegate that may move part of it. Connect a Solana wallet, or paste a Solana address above, to list them.">
        {!sol.address && <SolConnectList w={sol} title="Connect a Solana wallet" onError={setError} />}
        {solState.state === "scanning" && <p className="text-[13px] text-mut" role="status">Reading token accounts…</p>}
        {solState.state === "failed" && <p className="text-[13px] text-warn" role="alert">Not scanned: Solana did not answer ({solState.error}). <button type="button" className="underline" onClick={() => solOwner && void scanSol(solOwner)}>Try again</button></p>}
        {solState.state === "done" && (solState.list.length ? (
          <>
            <ul className="space-y-2">
              {solState.list.map((d) => (
                <li key={d.account} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-white/[0.02] p-3 text-[13px]">
                  <span className="min-w-0">
                    <a className="num text-fg hover:underline" href={`https://solscan.io/token/${d.mint}`} target="_blank" rel="noreferrer" title={d.mint}>{short(d.mint)}</a>
                    <span className="text-mut"> delegate </span>
                    <a className="num text-fg hover:underline" href={`https://solscan.io/account/${d.delegate}`} target="_blank" rel="noreferrer" title={d.delegate}>{short(d.delegate)}</a>
                    <span className="text-mut"> may move </span><span className="num text-fg">{fmtAmount(Number(formatUnits(d.amount < d.balance ? d.amount : d.balance, d.decimals)))}</span>
                    <span className="text-mut"> of </span><span className="num text-fg">{fmtAmount(Number(formatUnits(d.balance, d.decimals)))}</span>
                  </span>
                  <button type="button" className="btn-danger btn-sm" disabled={!solCanAct || solBusy} onClick={() => void revokeSol([d])}>Revoke</button>
                </li>
              ))}
            </ul>
            {solState.list.length > 1 && <button type="button" className="btn-danger w-full" disabled={!solCanAct || solBusy} onClick={() => void revokeSol(solState.list)}>{solBusy ? "Working…" : `Revoke all ${solState.list.length}`}</button>}
            {!solCanAct && <p className="text-[12px] text-mut">Read-only: connect the wallet {solOwner ? short(solOwner) : ""} to revoke.</p>}
          </>
        ) : <p className="text-[13px] text-mut">No token delegations on {solOwner ? short(solOwner) : "this wallet"}: every token account was read.</p>)}
        {solNote && <p role="status" className={"rounded-lg border px-3 py-2 text-[13px] " + (solNote.tone === "ok" ? "border-up/30 bg-up/[0.06] text-up" : "border-danger/30 bg-danger/[0.06] text-danger")}>{solNote.text}{solNote.hash ? <> <a className="underline" href={`https://solscan.io/tx/${solNote.hash}`} target="_blank" rel="noreferrer">View transaction ↗</a></> : null}</p>}
      </Panel>

      <section className="card space-y-2 p-4 text-[13px] leading-relaxed text-mut sm:p-5" aria-label="Other chains">
        <h2 className="text-[14px] font-semibold text-fg">Other chains</h2>
        <p><span className="font-medium text-fg">Sui and Aptos:</span> nothing to revoke. Tokens there sit in your own account and no contract can hold a standing allowance over them; a contract can only use what you hand it inside a transaction you sign.</p>
        <p><span className="font-medium text-fg">Starknet:</span> not scanned. Starknet tokens do have approvals, but there is no keyless index of them yet, so this page cannot list them. Check your Starknet wallet&apos;s own approvals view.</p>
        <p>A label next to a spender is a hint, not a safety rating. If you do not use an app any more, revoke it: it costs only the network fee, and the app simply asks again the next time you use it.</p>
      </section>
    </div>
  );
}
