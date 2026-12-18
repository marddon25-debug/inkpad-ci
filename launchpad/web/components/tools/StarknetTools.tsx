"use client";
// STARKNET ON /tools (behind NEXT_PUBLIC_STARKNET_TOOLS): send one token to many wallets, collect many wallets back
// into one, and generate wallets. All from this browser: the connected Starknet wallet signs the sends; generated or
// imported keys stay in this tab's memory (never stored, never logged, never sent), and leave only as the user's own
// download, encrypted unless they ask for a plain copy. A transfer shows as done only after its receipt says so.
import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import type { Hex } from "viem";
import { useToast } from "@/components/Toast";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { fmtUnits } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { getStarknetBundleSeed } from "@/lib/client/starknetBundleSeed";
import { starknetAdapter } from "@/lib/client/bundle/starknetAdapter";
import { withBase } from "@/lib/basePath";
import { takeMultisendPrefill } from "@/lib/client/snMultisendPrefill";
import { parseBulk } from "@/lib/starknet/bulkSend";
import { BulkRun } from "@/components/starknet/BulkRun";
import { CORE_TOKENS, voyager } from "@/lib/starknet/constants";
import { snAddress } from "@/lib/starknet/encode";
import { addressesCsv, decryptWallets, encryptWallets, importKeys, randomSeed, snWallets, SN_GEN_MAX, SN_OZ_ACCOUNT_CLASS, walletsCsv, type SnGenWallet, type SnKeyFile } from "@/lib/starknet/walletGen";
import type { LegResult } from "@/lib/bundle/adapter";
import { fmtAmount, shortAddr } from "@/lib/format";
import { StarknetCctpMulti } from "./StarknetCctpMulti";
import { useSiteName } from "@/components/starknet/brand";

type Tab = "send" | "cctp" | "collect" | "wallets";
type Tok = { address: string; symbol: string; decimals: number };
const QUICK: Tok[] = CORE_TOKENS.filter((t) => ["STRK", "ETH", "USDC"].includes(t.symbol)).map((t) => ({ address: t.address, symbol: t.symbol, decimals: t.decimals }));
const STRK = QUICK.find((t) => t.symbol === "STRK")!;

/** A browser download of `text` (the only way keys leave this page). */
function download(name: string, text: string, type = "text/plain") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5_000);
}

async function readTokenMeta(addr: string): Promise<Tok | null> {
  const a = snAddress(addr);
  if (!a) return null;
  const r = await fetch(withBase(`/api/starknet/route?starknet=1&q=${encodeURIComponent(a)}`)).then((x) => x.json()).catch(() => null) as { tokens?: { address: string; symbol: string; decimals: number }[] } | null;
  const t = r?.tokens?.find((x) => BigInt(x.address) === BigInt(a));
  return t ? { address: a, symbol: t.symbol, decimals: t.decimals } : null;
}

function TokenChoice({ tok, setTok }: { tok: Tok; setTok: (t: Tok) => void }) {
  const [custom, setCustom] = useState("");
  const [err, setErr] = useState("");
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {QUICK.map((t) => <button key={t.symbol} type="button" aria-pressed={tok.address === t.address} onClick={() => setTok(t)} className={clsx("min-h-[34px] rounded-lg border px-3 text-xs font-semibold", tok.address === t.address ? "border-acc/60 text-acc" : "border-white/10 text-mut hover:text-fg")}>{t.symbol}</button>)}
      <input className="input min-w-[12rem] flex-1 py-1.5 font-mono text-[11px]" placeholder="or any token address" value={custom} aria-label="Token address"
        onChange={(e) => setCustom(e.target.value.trim())}
        onBlur={async () => { setErr(""); if (!custom) return; const t = await readTokenMeta(custom); if (t) setTok(t); else setErr("Not a token STARKPad can read."); }} />
      {!QUICK.some((t) => t.address === tok.address) && <span className="text-xs text-acc">${tok.symbol}</span>}
      {err && <span className="w-full text-[11px] text-danger">{err}</span>}
    </div>
  );
}

export function StarknetTools({ initial = "send" }: { initial?: Tab } = {}) {
  const [tab, setTab] = useState<Tab>(initial);
  const [wallets, setWallets] = useState<SnGenWallet[]>([]);
  const [prefill, setPrefill] = useState("");
  return (
    <div className="space-y-4" data-testid="starknet-tools">
      <div className="grid grid-cols-2 gap-1 rounded-xl sm:grid-cols-4 border border-white/[0.07] p-1 text-sm font-semibold" role="tablist" aria-label="Starknet tools">
        {([["send", "Send to many"], ["cctp", "USDC from other chains"], ["collect", "Collect"], ["wallets", "Wallets"]] as const).map(([k, l]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className={clsx("min-h-[40px] rounded-lg", tab === k ? "bg-acc/15 text-acc" : "text-mut hover:text-fg")}>{l}</button>
        ))}
      </div>
      {tab === "send" && <SendMany prefill={prefill} setWallets={setWallets} onCollect={() => setTab("collect")} />}
      {tab === "cctp" && <StarknetCctpMulti />}
      {tab === "collect" && <Collect wallets={wallets} setWallets={setWallets} />}
      {tab === "wallets" && <Wallets wallets={wallets} setWallets={setWallets} onFund={(list) => { setPrefill(list); setTab("send"); }} onCollect={() => setTab("collect")} />}
      <p className="text-[11px] text-mut">Starknet accounts are smart contracts: a new wallet deploys its own account on its first transaction (paid from its own STRK). Keys you generate or import stay in this tab only.</p>
    </div>
  );
}

/** Save generated keys: an encrypted file by default; a plain CSV only after the warning is ticked. `onSaved` fires
 *  once a file was downloaded (either kind). */
function KeyExport({ wallets, onSaved }: { wallets: SnGenWallet[]; onSaved?: () => void }) {
  const toast = useToast();
  const [pw, setPw] = useState(""), [pw2, setPw2] = useState("");
  const [plainOk, setPlainOk] = useState(false);
  async function exportEncrypted() {
    if (pw !== pw2) return toast({ kind: "err", text: "The passwords don't match." });
    try { download("starknet-wallets.json", JSON.stringify(await encryptWallets(wallets, pw)), "application/json"); setPw(""); setPw2(""); onSaved?.(); }
    catch (e) { toast({ kind: "err", text: (e as Error).message }); }
  }
  return (
    <div className="space-y-2 border-t border-white/[0.06] pt-3">
      <p className="text-xs font-semibold">Save the keys (encrypted)</p>
      <div className="flex flex-col gap-2 sm:flex-row">
        <input type="password" className="input flex-1 py-1.5 text-xs" placeholder="Password (10+ characters)" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" aria-label="Password" />
        <input type="password" className="input flex-1 py-1.5 text-xs" placeholder="Same password again" value={pw2} onChange={(e) => setPw2(e.target.value)} autoComplete="new-password" aria-label="Repeat password" />
        <button type="button" className="btn-primary btn-sm" disabled={pw.length < 10 || !pw2} onClick={() => void exportEncrypted()}>Download file</button>
      </div>
      <label className="flex items-center gap-2 text-[11px] text-mut"><input type="checkbox" checked={plainOk} onChange={(e) => setPlainOk(e.target.checked)} /> I understand a plain copy lets anyone who sees it take the funds</label>
      {plainOk && <button type="button" className="btn-ghost btn-sm text-warn" onClick={() => { download("starknet-wallets-PLAIN.csv", walletsCsv(wallets), "text/csv"); onSaved?.(); }}>Download plain CSV (unencrypted)</button>}
    </div>
  );
}

// ── one wallet → many ─────────────────────────────────────────────────────────────────────────────────────────
function SendMany({ prefill, setWallets, onCollect }: { prefill: string; setWallets: (w: SnGenWallet[]) => void; onCollect: () => void }) {
  const site = useSiteName(); // whose fee line this is: the site you are on
  const toast = useToast();
  const { conn, address } = useStarknetWallet();
  const [tok, setTok] = useState<Tok>(STRK);
  const [list, setList] = useState(prefill);
  // wallets generated right here as the recipients: Send stays blocked until their keys are saved (or the user says
  // they don't need them), so funds never go to wallets nobody can open
  const [gen, setGen] = useState<SnGenWallet[]>([]);
  const [genN, setGenN] = useState("10");
  const [keysSaved, setKeysSaved] = useState(false);
  const [skipKeys, setSkipKeys] = useState(false);
  const genBlocked = gen.length > 0 && !keysSaved && !skipKeys;
  // wallets handed over from the bundle desk ("Send to these"): addresses only
  useEffect(() => { const a = takeMultisendPrefill(); if (a.length) setList(a.join("\n")); }, []);
  function generateHere() {
    const n = Math.max(1, Math.min(SN_GEN_MAX, Number(genN) || 0));
    const ws = snWallets(randomSeed(), 0, n);
    setGen(ws); setWallets(ws); setKeysSaved(false); setSkipKeys(false);
    setList(ws.map((w) => w.address).join("\n"));
  }
  const [each, setEach] = useState("");
  const plan = useMemo(() => parseBulk(list, tok.decimals, each), [list, tok, each]);
  const ok = !plan.errors.length && plan.rows.length > 0;

  return (
    <div className="card space-y-3 p-4">
      {!conn && <div className="flex flex-wrap items-center gap-3"><span className="text-sm text-mut">Connect the Starknet wallet that pays.</span><StarknetConnect /></div>}
      <TokenChoice tok={tok} setTok={setTok} />
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <label className="flex items-center gap-1.5 text-mut">Amount for every line without one <input className="input w-28 py-1.5 text-right" inputMode="decimal" placeholder="0" value={each} onChange={(e) => setEach(e.target.value.replace(/[^\d.]/g, ""))} aria-label="Amount each" /> {tok.symbol}</label>
        <label className="btn-ghost btn-sm cursor-pointer">Import CSV<input type="file" accept=".csv,.txt,text/csv,text/plain" className="sr-only" onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) setList(await f.text()); }} /></label>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs" data-generate-recipients>
        <label className="flex items-center gap-1.5 text-mut">Generate <input className="input w-16 py-1.5 text-right" inputMode="numeric" value={genN} onChange={(e) => setGenN(e.target.value.replace(/\D/g, ""))} aria-label="How many wallets to generate" /> new wallets</label>
        <button type="button" className="btn-ghost btn-sm" onClick={generateHere}>Generate and fill</button>
        {gen.length > 0 && <button type="button" className="btn-ghost btn-sm" onClick={onCollect}>Collect from them later</button>}
      </div>
      {gen.length > 0 && (
        <div className={clsx("rounded-xl border px-3 py-2", genBlocked ? "border-warn/40" : "border-up/25")}>
          <p className="text-[12px]">{gen.length} new OpenZeppelin wallets filled in below. {keysSaved ? "Keys saved." : skipKeys ? "Keys not saved (your choice)." : <b>Save their keys before sending: they exist only in this tab.</b>}</p>
          {!keysSaved && <KeyExport wallets={gen} onSaved={() => setKeysSaved(true)} />}
          {!keysSaved && <label className="mt-2 flex items-center gap-2 text-[11px] text-mut"><input type="checkbox" checked={skipKeys} onChange={(e) => setSkipKeys(e.target.checked)} /> Send without saving: I accept that anything sent to these wallets is lost if this tab closes</label>}
        </div>
      )}
      <textarea className="input min-h-[150px] font-mono text-[11px]" spellCheck={false} placeholder={"address, amount  (one per line; CSV works)\n0x0123…abcd, 25\n0x0456…ef01"} value={list} onChange={(e) => setList(e.target.value)} aria-label="Recipients" />
      {plan.errors.length > 0 && <ul role="alert" className="space-y-0.5 text-[11px] text-danger">{plan.errors.slice(0, 6).map((x) => <li key={x}>{x}</li>)}</ul>}
      {/* as few transactions as this wallet allows, each dry-run first, counted after its receipt, resumable */}
      <BulkRun tok={tok} rows={ok ? plan.rows : []} duplicates={ok ? plan.duplicates : 0} disabled={genBlocked} blockedLabel="Save the new wallets' keys first" onFinished={(r) => { if (!r.failure && !r.rejected.length) toast({ kind: "ok", text: `Sent ${tok.symbol} to ${r.paid.length} wallets.` }); }} />
      <p className="text-[10.5px] text-mut" data-fee-line="send">Fees: {site} takes nothing. Network fee only, in as few transactions as your wallet allows, shown before you sign{address ? ` (paid by ${shortAddr(address)})` : ""}.</p>
    </div>
  );
}

// ── many wallets → one ────────────────────────────────────────────────────────────────────────────────────────
function Collect({ wallets, setWallets }: { wallets: SnGenWallet[]; setWallets: (w: SnGenWallet[]) => void }) {
  const site = useSiteName(); // whose fee line this is: the site you are on
  const toast = useToast();
  const { address } = useStarknetWallet();
  const [tok, setTok] = useState<Tok>(STRK);
  const [to, setTo] = useState("");
  const [paste, setPaste] = useState("");
  const [importErr, setImportErr] = useState<string[]>([]);
  const [bal, setBal] = useState<Map<string, { strk: bigint; tok: bigint; ok: boolean }>>(new Map());
  const [legs, setLegs] = useState<LegResult[]>([]);
  const [busy, setBusy] = useState(false);
  const dest = snAddress(to || address || "");

  async function read() {
    const r = await starknetAdapter.readBalances(tok.address, wallets.map((w) => w.address));
    setBal(new Map(r.map((b) => [b.address, { strk: b.quote, tok: b.tokens, ok: b.ok }])));
  }
  async function collect() {
    if (!dest || !wallets.length || busy) return;
    setBusy(true);
    try {
      const res = await starknetAdapter.sweep({ token: tok.address, to: dest, wallets: wallets.map((w) => ({ address: w.address, secret: w.privateKey })), onLeg: setLegs });
      const n = res.filter((l) => l.phase === "done").length;
      toast({ kind: n ? "ok" : "info", text: `${n} of ${wallets.length} wallets collected.` });
      void read();
    } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(false); }
  }
  const total = (k: "strk" | "tok") => [...bal.values()].reduce((a, b) => a + (b.ok ? b[k] : 0n), 0n);
  // collected = only legs whose receipt landed (phase "done"), from what each sweep moved
  const landedLegs = legs.filter((l) => l.phase === "done" && l.moved);
  const got = { strk: landedLegs.reduce((a, l) => a + l.moved!.native, 0n), tok: landedLegs.reduce((a, l) => a + (l.moved!.tokens[tok.address.toLowerCase()] ?? Object.values(l.moved!.tokens)[0] ?? 0n), 0n) };

  return (
    <div className="card space-y-3 p-4">
      <p className="text-[12px] text-mut">Each wallet sends everything it holds of the token, then its STRK minus its own gas, to one address: one transaction per wallet (a wallet whose account isn&apos;t deployed yet deploys it first, from its own STRK).</p>
      {!wallets.length && (
        <div className="space-y-2">
          <textarea className="input min-h-[90px] font-mono text-[11px]" spellCheck={false} placeholder={"Private keys, one per line (or address, key). Stays in this tab."} value={paste} onChange={(e) => setPaste(e.target.value)} aria-label="Private keys" autoComplete="off" />
          <button type="button" className="btn-ghost btn-sm" disabled={!paste.trim()} onClick={() => { const r = importKeys(paste); setImportErr(r.errors); if (r.wallets.length) { setWallets(r.wallets); setPaste(""); } }}>Load wallets</button>
          {importErr.length > 0 && <ul role="alert" className="text-[11px] text-danger">{importErr.slice(0, 5).map((x) => <li key={x}>{x}</li>)}</ul>}
          <p className="text-[10.5px] text-mut">Or generate or open a wallet file in the Wallets tab.</p>
        </div>
      )}
      {wallets.length > 0 && (
        <>
          <TokenChoice tok={tok} setTok={(t) => { setTok(t); setBal(new Map()); }} />
          <input className={clsx("input py-1.5 font-mono text-xs", to && !snAddress(to) && "border-danger/60")} placeholder={address ? `${shortAddr(address)} (your connected wallet)` : "Send everything to (Starknet address)"} value={to} onChange={(e) => setTo(e.target.value.trim())} aria-label="Collect to" />
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-mut">
            <span>{wallets.length} wallets{bal.size ? ` · ${fmtUnits(total("strk"), 18, 4)} STRK${tok.address !== STRK.address ? ` · ${fmtUnits(total("tok"), tok.decimals, 4)} ${tok.symbol}` : ""}` : ""}</span>
            <span className="flex gap-2"><button type="button" className="btn-ghost btn-sm" onClick={() => void read()}>Read balances</button><button type="button" className="btn-ghost btn-sm" onClick={() => { setWallets([]); setBal(new Map()); setLegs([]); }}>Clear</button></span>
          </div>
          <button type="button" className="btn-primary min-h-[44px] w-full" disabled={!dest || busy} onClick={() => void collect()}>{busy ? "Collecting…" : `Collect ${wallets.length} wallets to ${dest ? shortAddr(dest) : "-"}`}</button>
          <p className="text-[10.5px] text-mut" data-fee-line="collect">Fees: {site} takes nothing. Each wallet pays its own network fee from its STRK (plus its account deploy the first time).</p>
          {landedLegs.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-up/25 px-3 py-2 text-[12px]" data-collected>
              <span>Collected (landed): <b>{fmtUnits(got.strk, 18, 4)} STRK</b>{tok.address !== STRK.address ? <> · <b>{fmtUnits(got.tok, tok.decimals, 4)} {tok.symbol}</b></> : null} from {landedLegs.length} wallet{landedLegs.length === 1 ? "" : "s"}</span>
              <button type="button" className="btn-ghost btn-sm" onClick={() => download("starknet-collect-results.csv", ["wallet,status,strk,token,tx", ...legs.map((l) => `${l.address},${l.phase},${l.phase === "done" && l.moved ? fmtUnits(l.moved.native, 18, 18) : ""},${l.phase === "done" && l.moved ? fmtUnits(Object.values(l.moved.tokens)[0] ?? 0n, tok.decimals, tok.decimals) : ""},${l.hash ?? ""}`)].join("\n"), "text/csv")}>Export results CSV</button>
            </div>
          )}
          {legs.length > 0 && (
            <ul className="max-h-60 space-y-0.5 overflow-y-auto text-[11px]">
              {legs.map((l) => <li key={l.address} className="flex justify-between gap-2"><span className="font-mono">{shortAddr(l.address)}</span><span className={clsx(l.phase === "done" ? "text-up" : l.phase === "failed" ? "text-danger" : "text-mut")}>{l.phase}{l.note ? ` · ${l.note}` : ""}{l.hash ? <> · <a href={voyager("tx", l.hash)} target="_blank" rel="noreferrer" className="underline decoration-dotted">tx</a></> : null}</span></li>)}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

// ── wallet generation ─────────────────────────────────────────────────────────────────────────────────────────
function Wallets({ wallets, setWallets, onFund, onCollect }: { wallets: SnGenWallet[]; setWallets: (w: SnGenWallet[]) => void; onFund: (list: string) => void; onCollect: () => void }) {
  const toast = useToast();
  const { conn, address } = useStarknetWallet();
  const [count, setCount] = useState("10");
  const [busy, setBusy] = useState(false);
  const [deployFee, setDeployFee] = useState<number | null | "unread">(null);
  const [fileErr, setFileErr] = useState("");

  async function generate(fromWallet: boolean) {
    const n = Math.max(1, Math.min(SN_GEN_MAX, Number(count) || 0));
    setBusy(true);
    try {
      // from the connected wallet: the same wallets come back on any device by signing again (stability-checked)
      const seed: Hex = fromWallet ? await getStarknetBundleSeed(conn!, address!) : randomSeed();
      setWallets(snWallets(seed, 0, n));
      void estimateDeploy();
      if (!fromWallet) toast({ kind: "info", text: "Random wallets: download the encrypted file now. Nothing can bring them back otherwise." });
    } catch (e) { toast({ kind: "err", text: walletError(e) }); } finally { setBusy(false); }
  }
  async function estimateDeploy() {
    try {
      const s = await import("starknet");
      const provider = new s.RpcProvider({ nodeUrl: new URL(withBase("/api/starknet/rpc"), window.location.href).toString(), chainId: s.constants.StarknetChainId.SN_MAIN, blockIdentifier: s.BlockTag.PRE_CONFIRMED });
      const pk = s.stark.randomAddress(), pub = s.ec.starkCurve.getStarkKey(pk);
      const addr = s.hash.calculateContractAddressFromHash(pub, SN_OZ_ACCOUNT_CLASS, [pub], 0);
      const e = await new s.Account({ provider, address: addr, signer: pk, cairoVersion: "1" }).estimateAccountDeployFee({ classHash: SN_OZ_ACCOUNT_CLASS, constructorCalldata: [pub], addressSalt: pub, contractAddress: addr });
      setDeployFee(Number(BigInt(e.overall_fee)) / 1e18);
    } catch { setDeployFee("unread"); }
  }
  async function openFile(f: File) {
    setFileErr("");
    const p = window.prompt("The file's password");
    if (!p) return;
    try { setWallets(await decryptWallets(JSON.parse(await f.text()) as SnKeyFile, p)); void estimateDeploy(); }
    catch (e) { setFileErr((e as Error).message); }
  }

  return (
    <div className="card space-y-3 p-4">
      <p className="text-[12px] text-mut">
        OpenZeppelin accounts (class <span className="font-mono">{shortAddr(SN_OZ_ACCOUNT_CLASS)}</span>), derived from one seed: wallet #1, #2… are always the same for the same seed.
        They work here, on STARKPad and with starknet.js / sncast; <b className="text-fg">Argent X and Braavos can&apos;t import them</b> (those wallets only import their own account types).
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-xs text-mut">How many <input className="input w-20 py-1.5 text-right" inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value.replace(/\D/g, ""))} aria-label="How many wallets" /> (up to {SN_GEN_MAX})</label>
        {conn && address
          ? <button type="button" className="btn-primary btn-sm" disabled={busy} onClick={() => void generate(true)}>{busy ? "Sign in your wallet…" : "From my Starknet wallet (recoverable)"}</button>
          : <StarknetConnect />}
        <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={() => void generate(false)}>Random</button>
        <label className="btn-ghost btn-sm cursor-pointer">Open a wallet file<input type="file" accept=".json,application/json" className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void openFile(f); }} /></label>
      </div>
      {fileErr && <p role="alert" className="text-[11px] text-danger">{fileErr}</p>}
      {wallets.length > 0 && (
        <>
          <p className="rounded-xl border border-white/[0.07] px-3 py-2 text-[12px]">
            Each wallet&apos;s first transaction deploys its account: about <b>{deployFee === null ? "…" : deployFee === "unread" ? "-" : `${fmtAmount(deployFee)} STRK`}</b> each right now ({deployFee !== null && deployFee !== "unread" ? `${fmtAmount(deployFee * wallets.length)} STRK for all ${wallets.length}` : "read live"}), paid from the wallet&apos;s own STRK, so fund each with at least that plus what it will spend.
          </p>
          <ul className="max-h-56 space-y-0.5 overflow-y-auto font-mono text-[11px]">
            {wallets.slice(0, 200).map((w) => <li key={w.address} className="flex justify-between gap-2"><span className="text-mut">#{w.index + 1}</span><a href={voyager("contract", w.address)} target="_blank" rel="noreferrer" className="truncate hover:text-acc">{w.address}</a></li>)}
            {wallets.length > 200 && <li className="text-mut">…and {wallets.length - 200} more</li>}
          </ul>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-ghost btn-sm" onClick={() => onFund(wallets.map((w) => w.address).join("\n"))}>Fund these (Send to many)</button>
            <button type="button" className="btn-ghost btn-sm" onClick={onCollect}>Collect from these</button>
            <button type="button" className="btn-ghost btn-sm" onClick={() => download("starknet-addresses.csv", addressesCsv(wallets), "text/csv")}>Addresses CSV</button>
          </div>
          <KeyExport wallets={wallets} />
        </>
      )}
    </div>
  );
}
