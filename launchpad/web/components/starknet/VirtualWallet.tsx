"use client";
// The STARKPad account of an EVM or Solana wallet (lib/client/virtualStarknet.ts), owner 2026-12-10: "only one address
// for each wallet ... a signature can bring it up ... easy to recall the wallet and check it ... show by side what is
// holding". One card per connected wallet:
//   - its ONE Starknet account: short address with copy, explorer link, total USD, and the holdings beside it;
//   - remembered in this browser: shown read-only with NO signature (balances are public reads);
//   - "Unlock to trade" signs once; the first deposit into an account asks once more (copy / Fund confirm it);
//   - Solana funds left in the account from before 9 Dec 2026: one small row, "Recover" moves them here in one
//     transaction (lib/client/virtualRecover.ts), and the row is gone once only dust is left there.
// Unknown values show "-"; numbers go through lib/format.ts. No emojis.
import { useEffect, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { DASH, fmtAmount, fmtUsd, shortAddr } from "@/lib/format";
import { useHub } from "@/lib/client/wallets/useWallets";
import { openWalletSheet } from "@/lib/client/wallets/hub";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { useStarknetBalances, type SnHolding } from "@/lib/client/liveBalance";
import { knownRecord, subscribeKnown, type KnownRecord } from "@/lib/client/knownAccounts";
import { isVirtualHost } from "@/lib/starknet/virtualHost";
import { STRK } from "@/lib/starknet/constants";
import { aboveDust } from "@/lib/starknet/moveAll";
import { accountCardView } from "@/lib/starknet/accountCard";
import { walletError } from "@/lib/client/walletError";
import type { SourceKind } from "@/lib/starknet/virtualAccount";
import { Check, Close, Copy, ExternalLink } from "@/components/icons";

type Mod = typeof import("@/lib/client/virtualStarknet");
let mod: Promise<Mod> | null = null;
const load = () => (mod ??= import("@/lib/client/virtualStarknet"));
let snap: { info: ReturnType<Mod["virtualInfo"]> } = { info: null };
const listeners = new Set<() => void>();
let wired = false;
function wire() {
  if (wired) return;
  wired = true;
  void load().then((m) => {
    const set = () => { snap = { info: m.virtualInfo() }; listeners.forEach((f) => f()); };
    m.subscribeVirtual(set);
    set();
  });
}
function useVirtual() {
  useEffect(wire, []);
  return useSyncExternalStore((f) => (listeners.add(f), () => void listeners.delete(f)), () => snap, () => snap).info;
}

/** True on hosts that offer the account (starkpad.fun, local dev). False on the server and the first paint. */
function useAllowed() {
  const [ok, setOk] = useState(false);
  useEffect(() => setOk(isVirtualHost(window.location.host)), []);
  return ok;
}

/** The address this browser remembers for a wallet + text (public), kept current. */
function useKnown(kind: SourceKind | null, source: string, gen: 1 | 2): KnownRecord | null {
  const [rec, setRec] = useState<KnownRecord | null>(null);
  useEffect(() => {
    if (!kind) { setRec(null); return; }
    const read = () => setRec(knownRecord(kind, source, gen));
    read();
    return subscribeKnown(read);
  }, [kind, source, gen]);
  return rec;
}

const sameFelt = (a: string | null | undefined, b: string | null | undefined) => { try { return !!a && !!b && BigInt(a) === BigInt(b); } catch { return false; } };
const rawPositive = (h: { raw: string }) => { try { return BigInt(h.raw) > 0n; } catch { return false; } };
const voyager = (a: string) => `https://voyager.online/contract/${a}`;
const cancelled = (m: string) => /reject|denied|cancel|declin/i.test(m);

/** "0.2141 STRK" / "9.94 USDC and 0.2 STRK" / "... and 2 more". */
export function holdingsText(list: readonly { symbol?: string; amount?: number }[]): string {
  const parts = list.slice(0, 2).map((h) => fmtAmount(h.amount, h.symbol || "token"));
  return parts.join(" and ") + (list.length > 2 ? ` and ${list.length - 2} more` : "");
}

function Holdings({ list, loading }: { list: SnHolding[]; loading: boolean }) {
  if (!list.length) return <p className="text-[11px] text-mut">{loading ? "Reading..." : "Nothing held yet."}</p>;
  const shown = list.slice(0, 6);
  return (
    <ul className="space-y-0.5" data-sp-holdings>
      {shown.map((h) => (
        <li key={h.address} className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-2 text-[11.5px]">
          <span className="truncate font-semibold text-fg" title={h.name}>{h.symbol || DASH}</span>
          <span className="num text-right text-fg/90">{fmtAmount(h.amount)}</span>
          <span className="num w-[54px] text-right text-mut">{typeof h.usd === "number" ? fmtUsd(h.usd) : DASH}</span>
        </li>
      ))}
      {list.length > shown.length && <li className="text-[10.5px] text-mut"><Link href="/starknet#portfolio" className="hover:text-fg">and {list.length - shown.length} more</Link></li>}
    </ul>
  );
}

/** One wallet's STARKPad account: read-only when remembered, "Unlock to trade" signs once. */
export function StarkpadAccountCard({ kind, source, onClose }: { kind: SourceKind; source: string; onClose?: () => void }) {
  const allowed = useAllowed();
  const info = useVirtual();
  const hub = useHub();
  const { conn } = useStarknetWallet();
  const rec = useKnown(kind, source, kind === "solana" ? 2 : 1);
  const oldRec = useKnown(kind === "solana" ? "solana" : null, source, 1);
  // read-only with NO signature when remembered: only "Unlock to trade" signs (lib/starknet/accountCard.ts)
  const view = accountCardView({ kind, source, info, remembered: rec });
  const mine = view.mode === "open";
  const address = view.address;
  const bal = useStarknetBalances(address);
  const oldAddr = oldRec && !sameFelt(oldRec.address, address) ? oldRec.address : null;
  const oldBal = useStarknetBalances(oldAddr);
  const [busy, setBusy] = useState<"" | "unlock" | "confirm" | "recover">("");
  const [step, setStep] = useState("");
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");
  const [copied, setCopied] = useState(false);
  const [more, setMore] = useState(false);
  const [recoverAsk, setRecoverAsk] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [ack, setAck] = useState(false);
  const [keyText, setKeyText] = useState("");
  if (!allowed) return null;
  // one address per wallet: a linked account for this EVM wallet (never on this host, lib/starknet/linkedFlag.ts) wins
  if (kind === "evm" && conn?.wallet.id === `linked:evm:${source.toLowerCase()}`) return null;

  const walletName = (kind === "solana" ? hub.conns.solana?.name : hub.conns.evm?.name) || "Your wallet";
  const held = (bal.value?.holdings ?? []).filter(rawPositive).sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1));
  const priced = held.filter((h) => typeof h.usd === "number");
  const total = !bal.value ? null : held.length === 0 ? 0 : priced.length ? priced.reduce((s, h) => s + (h.usd as number), 0) : null;
  const active = mine && !!conn?.wallet.local && sameFelt(conn.address, address);
  const oldWorth = oldAddr ? aboveDust(oldBal.value?.holdings ?? [], STRK.address) : [];

  const unlock = async () => {
    setErr(""); setNote("");
    setBusy("unlock");
    try { await (await load()).unlockVirtualStarknet(kind); }
    catch (e) { const m = walletError(e); setErr(cancelled(m) ? "Signature cancelled: nothing was opened." : m); }
    finally { setBusy(""); }
  };
  // The address is where deposits go: an account no open has reproduced yet confirms once before it is copied.
  const copy = async () => {
    if (!address) return;
    setErr(""); setNote("");
    if (view.copyConfirms) {
      setBusy("confirm");
      try { await (await load()).ensureVirtualConfirmed(); }
      catch (e) { const m = walletError(e); setErr(cancelled(m) ? "Cancelled: copy it after confirming once." : m); setBusy(""); return; }
      setBusy("");
    }
    try { await navigator.clipboard.writeText(address); setCopied(true); setTimeout(() => setCopied(false), 1500); }
    catch { setNote(view.copyConfirms ? "Confirmed. Press copy again to copy the address." : `Couldn't copy here. The address is ${address}`); }
  };
  const recover = async () => {
    setErr(""); setNote(""); setRecoverAsk(false); setMore(false);
    setBusy("recover");
    try {
      const r = await (await import("@/lib/client/virtualRecover")).recoverEarlierFunds({
        onStep: (s) => setStep(s === "main" ? "Unlock your account in your wallet..." : s === "old" ? `Sign the old request in ${walletName} (it warns about its date once)...` : "Moving everything to your account..."),
      });
      setNote(r.moved.length ? `Moved ${holdingsText(r.moved)} to your account ${shortAddr(r.to)}.` : `Your account from before 9 Dec (${shortAddr(r.from)}) holds nothing worth moving.`);
      void oldBal.refresh(); void bal.refresh();
    } catch (e) { const m = walletError(e); setErr(cancelled(m) ? "Cancelled: nothing was moved." : m); }
    finally { setBusy(""); setStep(""); }
  };

  return (
    <div className="space-y-2 rounded-xl border border-white/[0.07] bg-black/20 p-2.5 text-left text-xs" data-sp-account={view.mode}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-[12px] font-semibold text-fg">STARKPad account <span className="font-normal text-mut">on Starknet</span></p>
        <span className={`text-[10.5px] ${mine ? "text-up" : "text-mut"}`}>{mine ? (active ? "Unlocked" : "Unlocked, not in use") : "Locked"}</span>
      </div>

      {address ? (
        <div className="grid grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-1.5">
              <span className="num truncate text-[12px] text-fg" title={address}>{shortAddr(address)}</span>
              {view.canCopy && (
                <button type="button" disabled={busy !== ""} onClick={() => void copy()} aria-label="Copy Starknet address" title={view.copyConfirms ? "Your wallet confirms once before your first deposit" : "Copy"} className="text-mut hover:text-acc disabled:opacity-50" data-sp-copy>
                  {copied ? <Check size={12} className="text-up" /> : <Copy size={12} />}
                </button>
              )}
              <a href={voyager(address)} target="_blank" rel="noreferrer" aria-label="View on Voyager" className="text-mut hover:text-acc"><ExternalLink size={11} /></a>
            </div>
            <div className="num text-[17px] font-semibold text-white" title={priced.length < held.length ? `${held.length - priced.length} held without a price (not in the total)` : undefined}>
              {total === null ? (bal.value || bal.error ? DASH : "...") : fmtUsd(total)}
            </div>
            <div className="text-[10.5px] text-mut">Total value</div>
          </div>
          <Holdings list={held} loading={!bal.value && !bal.error} />
        </div>
      ) : (
        <p className="text-[11.5px] text-mut">Your own Starknet account, opened by this wallet. One free signature shows it; it sends nothing. The same wallet always opens the same account.</p>
      )}

      <div className="flex flex-wrap gap-2">
        {!mine ? (
          <button type="button" disabled={busy !== ""} onClick={() => void unlock()} className="min-h-9 flex-1 rounded-lg px-3 font-bold text-[#1a0b08] disabled:opacity-50" style={{ background: "linear-gradient(90deg,#EC796B,#FE4A3C)" }} data-sp-unlock>
            {busy === "unlock" ? "Sign in your wallet..." : "Unlock to trade"}
          </button>
        ) : (
          <>
            <Link href="/starknet#bridge" onClick={onClose} className="min-h-9 flex-1 rounded-lg px-3 py-2 text-center font-bold text-[#1a0b08]" style={{ background: "linear-gradient(90deg,#EC796B,#FE4A3C)" }} data-sp-fund>Fund</Link>
            {active ? (
              <button type="button" onClick={() => void load().then((m) => m.lockVirtualStarknet())} className="min-h-9 rounded-lg border border-white/15 px-3 font-semibold hover:border-white/30">Lock</button>
            ) : (
              <button type="button" onClick={() => void load().then((m) => m.reconnectVirtual())} className="min-h-9 rounded-lg border border-[#EC796B]/50 px-3 font-semibold text-[#EC796B]">Use this account</button>
            )}
          </>
        )}
        <button type="button" onClick={() => setMore((x) => !x)} className="min-h-9 rounded-lg px-2 text-[11px] text-mut hover:text-fg" aria-expanded={more} data-sp-more>{more ? "Less" : "More"}</button>
      </div>
      {busy === "confirm" && <p role="status" className="text-[11px] text-mut">Confirm in your wallet: once, before your first deposit.</p>}

      {kind === "solana" && oldWorth.length > 0 && (
        <div className="rounded-lg border border-white/[0.08] px-2 py-1.5" data-sp-recover-row>
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 text-[11.5px] text-fg">Funds from before 9 Dec: <span className="num">{holdingsText(oldWorth)}</span></span>
            <button type="button" disabled={busy !== ""} onClick={() => void recover()} className="shrink-0 rounded-md border border-[#EC796B]/50 px-2 py-1 text-[11px] font-semibold text-[#EC796B] hover:bg-[#EC796B]/10 disabled:opacity-50" data-sp-recover>Recover</button>
          </div>
          <p className="mt-0.5 text-[10.5px] text-mut">{walletName} will warn once that this old request carries an old date. That is expected: it moves everything here in one step.</p>
        </div>
      )}
      {busy === "recover" && step && <p role="status" className="text-[11px] text-mut">{step}</p>}

      {more && (
        <div className="space-y-1.5 border-t border-white/[0.06] pt-1.5 text-[11px]" data-sp-menu>
          {kind === "solana" && oldWorth.length === 0 && (
            !recoverAsk ? (
              <button type="button" disabled={busy !== ""} onClick={() => setRecoverAsk(true)} className="block text-left text-mut hover:text-fg disabled:opacity-50" data-sp-recover-link>Used STARKPad before 9 Dec 2026? Recover old funds</button>
            ) : (
              <div className="space-y-1 rounded-lg border border-white/[0.08] p-2">
                <p className="text-mut">This signs the request your account used before 9 Dec. {walletName} will warn once that it carries an old date: that is expected. Anything found there moves to this account in one step.</p>
                <div className="flex gap-2">
                  <button type="button" disabled={busy !== ""} onClick={() => void recover()} className="rounded-md border border-[#EC796B]/50 px-2 py-1 font-semibold text-[#EC796B] disabled:opacity-50">Continue</button>
                  <button type="button" onClick={() => setRecoverAsk(false)} className="px-2 py-1 text-mut hover:text-fg">Cancel</button>
                </div>
              </div>
            )
          )}
          {mine && !exportOpen && <button type="button" onClick={() => setExportOpen(true)} className="block text-left text-mut hover:text-fg">Export private key</button>}
          {mine && exportOpen && (
            <div className="space-y-1.5 rounded-xl border border-danger/40 bg-danger/5 p-2" data-virtual-export>
              <p className="font-semibold text-danger">Anyone who sees this key can take everything in this account.</p>
              <p className="text-mut">Use it only to import the account into Ready (Argent X) or Braavos on your own device. STARKPad will never ask you for it, and no support person needs it.</p>
              <label className="flex items-start gap-1.5">
                <input type="checkbox" checked={ack} onChange={(e) => { setAck(e.target.checked); if (!e.target.checked) setKeyText(""); }} className="mt-0.5" />
                <span>I understand: anyone with this key controls my account and its funds.</span>
              </label>
              <div className="flex gap-2">
                <button type="button" disabled={!ack} onClick={() => void load().then((m) => setKeyText(m.exportVirtualKey()))} className="rounded-lg border border-danger/50 px-2 py-1 font-semibold text-danger disabled:opacity-40">Show key</button>
                {keyText && <button type="button" onClick={() => void navigator.clipboard?.writeText(keyText)} className="rounded-lg border border-white/15 px-2 py-1">Copy</button>}
                <button type="button" onClick={() => { setExportOpen(false); setAck(false); setKeyText(""); }} className="rounded-lg px-2 py-1 text-mut hover:text-fg">Hide</button>
              </div>
              {keyText && <textarea readOnly value={keyText} rows={5} className="w-full resize-none rounded-lg bg-black/40 p-2 font-mono text-[10.5px]" aria-label="Private key export" spellCheck={false} autoComplete="off" />}
            </div>
          )}
          <p className="text-[10.5px] text-mut">The signature names starkpad.fun: never sign it anywhere else. Fund sends to this address through the Bridge; keep a little STRK for network fees.</p>
        </div>
      )}

      {note && <p role="status" className="text-[11px] text-fg">{note}</p>}
      {err && <p role="alert" className="text-[11px] text-danger">{err}</p>}
    </div>
  );
}

/** The panel StarknetConnect opens: the open account's card, else one card per connected EVM / Solana wallet, else
 *  the buttons that connect one. */
export function VirtualWallet({ onClose }: { onClose?: () => void }) {
  const allowed = useAllowed();
  const info = useVirtual();
  const hub = useHub();
  if (!allowed) return null;
  const evm = hub.conns.evm?.address ?? null;
  const sol = hub.conns.solana?.address ?? null;
  const cards: { kind: SourceKind; source: string }[] = info ? [{ kind: info.kind, source: info.source }] : [...(evm ? [{ kind: "evm" as const, source: evm }] : []), ...(sol ? [{ kind: "solana" as const, source: sol }] : [])];
  return (
    <div className="space-y-2 rounded-2xl border border-white/10 bg-white/[0.03] p-3 text-left text-xs" data-virtual-wallet={info ? "open" : "locked"}>
      <div className="flex items-start justify-between gap-2">
        <p className="text-sm font-semibold">{info ? "Your STARKPad account" : "Use your EVM or Solana wallet on Starknet"}</p>
        {onClose && <button type="button" onClick={onClose} className="text-mut hover:text-fg" aria-label="Close"><Close size={14} /></button>}
      </div>
      {cards.map((c) => (
        <div key={`${c.kind}:${c.source}`} className="space-y-1">
          <p className="text-[11px] text-mut">{c.kind === "evm" ? "EVM" : "Solana"} wallet <span className="num">{shortAddr(c.source)}</span></p>
          <StarkpadAccountCard kind={c.kind} source={c.source} onClose={onClose} />
        </div>
      ))}
      {!cards.length && (
        <>
          <p className="text-mut">Connect MetaMask, Rabby, Coinbase Wallet, Phantom, Solflare or another wallet you already use. One free signature opens your own STARKPad account on Starknet: one account per wallet, nothing to install, and trades sign right here with no popup.</p>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => openWalletSheet({ network: "evm", view: "connect", auto: true })} className="rounded-xl border border-white/15 px-2 py-2 font-semibold hover:border-white/30">Connect EVM wallet</button>
            <button type="button" onClick={() => openWalletSheet({ network: "solana", view: "connect", auto: true })} className="rounded-xl border border-white/15 px-2 py-2 font-semibold hover:border-white/30">Connect Solana wallet</button>
          </div>
        </>
      )}
    </div>
  );
}
