"use client";
// INK Launcher's Airdrop: a developer sends one token to many wallets in one transaction (PadAirdrop, no fee, no
// owner), or in as few as it takes. The list is read into exact amounts by lib/inkpad/airdrop.ts; the wallet approves exactly
// the list's total (never an unlimited allowance) and then signs the send (lib/inkpad/multisend.ts). "Sent" is shown only after
// the send's success receipt, and until Ink has answered the list is locked: a second press can never pay it twice.
import { useEffect, useMemo, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { readContract } from "wagmi/actions";
import { erc20Abi, formatUnits, type Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import { chainSaidNo } from "@/lib/server/chainAnswer";
import { ConnectNetworkButton } from "@/components/wallet/WalletButton";
import { ExternalLink } from "@/components/icons";
import { INKPAD } from "@/lib/inkpad/site";
import { INK_AIRDROP_MAX, inkAirdropAddress, inkAirdropArgs, inkAirdropBlocker, inkAirdropParse, type InkAirdropRow } from "@/lib/inkpad/airdrop";
import { inkKeepSend, inkKeptSend, inkMultisend, inkPartDone, inkPartFound, type InkPartEnd, type InkSendKept } from "@/lib/inkpad/multisend";
import { inkRefused } from "@/lib/inkpad/sent";
import { newTrade } from "@/lib/inkpad/tradeStep";
import { inkChain, inkTxUrl } from "./inkChain";
import { InkLate } from "./InkLate";
import { useTradeStep } from "./useTradeStep";

const LABEL = "block text-[12.5px] font-medium text-fg/90";
const HINT = "mt-1 block text-[11.5px] leading-relaxed text-mut";
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const show = (raw: bigint, decimals: number) => Number(formatUnits(raw, decimals)).toLocaleString("en-US", { maximumFractionDigits: 6 });

interface Tok { symbol: string; decimals: number; balance: bigint | null }
/** What has landed: one transaction, or the parts of a long list. (null: it landed under another hash than the wallet named.) */
interface Done { hashes: (Hex | null)[]; wallets: number; total: bigint; symbol: string; decimals: number }
const FAILED = "The airdrop transaction failed. Nothing was sent.";
/** A wallet may have named a hash that Ink will never see: after so long the button does not wait for it any more. */
const GIVE_UP_MS = 600_000;

export function InkAirdrop() {
  const cfg = inkChain();
  const air = inkAirdropAddress();
  const { address, isConnected } = useAccount();
  const [token, setToken] = useState("");
  const [tok, setTok] = useState<Tok | null>(null);
  const [tokError, setTokError] = useState("");
  const [text, setText] = useState("");
  const [each, setEach] = useState("");
  const [busy, setBusy] = useState(false);
  const says = useTradeStep(busy, "Getting ready…"); // what the send waits for, on its button
  const [error, setError] = useState("");
  const [done, setDone] = useState<Done | null>(null);
  const [late, setLate] = useState<Hex | null>(null); // sent, and Ink has not answered for a while
  const [held, setHeld] = useState(false); // (sent before this page was loaded, and not known yet)
  const sending = useRef(false), left = useRef(false);
  useEffect(() => { left.current = false; return () => { left.current = true; }; }, []);
  const fields = useRef({ token: "", text: "" }), named = useRef("");
  fields.current = { token, text };
  /** Nobody has typed anything here (a token that only the page's address names is not typed). */
  const untouched = () => !fields.current.text && ["", named.current].includes(fields.current.token);
  const asKept = (k: InkSendKept) => fields.current.token === k.token && fields.current.text === k.text;
  // /ink/airdrop?token=0x… opens for that token. (A list that was kept goes first, below.)
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get("token") ?? "";
    if (ADDR.test(t)) { named.current = t; setToken((was) => was || t); }
  }, []);
  /** A part that was on its way when the page was left, or that the wallet never named, is known: what it paid, and what is left of
   *  its list. */
  function known(owner: string, k: InkSendKept, r: InkPartEnd) {
    const s = k.sent;
    if (!s) return;
    if (r.ok) setDone({ hashes: [r.hash], wallets: s.wallets, total: BigInt(s.total), symbol: s.symbol, decimals: s.decimals });
    else setError(FAILED);
    const rest = r.ok ? s.rest : k.text;
    inkKeepSend(owner, rest ? { token: k.token, each: k.each, text: rest } : null);
    if (untouched() && rest) { setToken(k.token); setEach(k.each); }
    if (untouched() || asKept(k)) setText(rest);
  }

  // The page was left or reloaded in the middle of a list: what was on its way is asked after, and the wallets that were not
  // paid come back into the list. Until it is known the list stays empty and the button shut: it may have been paid.
  useEffect(() => {
    const k = cfg && air && address && !sending.current ? inkKeptSend(address) : null;
    if (!cfg || !air || !address || !k) return;
    let live = true;
    const s = k.sent, list = { chainId: cfg.chainId, owner: address, air, token: k.token as Hex };
    if (k.done && Date.now() - k.at < GIVE_UP_MS) setDone({ ...k.done, total: BigInt(k.done.total) });
    if (!s && !k.text) { inkKeepSend(address, null); return; }
    if (!s?.hash) {
      if (untouched()) { setToken(k.token); setText(k.text); setEach(k.each); }
      // (the wallet was asked, and the page was gone before it answered: looked for during two minutes, and before the next send)
      if (s) void (async () => {
        for (const end = Date.now() + 120_000; live && Date.now() < end; await new Promise((r) => setTimeout(r, 4_000))) {
          const r = await inkPartFound(list, { ...s, after: BigInt(s.after) }).catch(() => null);
          if (r && live && !sending.current) return known(address, k, r);
        }
      })();
      return () => { live = false; };
    }
    setLate(s.hash);
    const until = k.at + GIVE_UP_MS - Date.now(), open = setTimeout(() => setHeld(false), Math.max(0, until));
    setHeld(until > 0);
    void inkPartDone(list, { hash: s.hash, count: s.count, after: BigInt(s.after) }).then((r) => {
      if (!live || sending.current) return;
      known(address, k, r);
      setLate(null); setHeld(false);
    }, (e: Error) => { if (live && !sending.current) { inkKeepSend(address, null); setError(e.message.split("\n")[0].slice(0, 240)); setLate(null); setHeld(false); } });
    return () => { live = false; clearTimeout(open); setLate(null); setHeld(false); };
  }, [cfg, air, address]);

  // the token's own symbol, decimals and the connected wallet's balance, read from the chain
  useEffect(() => {
    setTok(null); setTokError("");
    if (!cfg || !ADDR.test(token)) return;
    let live = true, tries = 0;
    let later: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const a = token as `0x${string}`;
        const [symbol, decimals] = await Promise.all([
          readContract(wagmiConfig, { chainId: cfg.chainId, address: a, abi: erc20Abi, functionName: "symbol" }),
          readContract(wagmiConfig, { chainId: cfg.chainId, address: a, abi: erc20Abi, functionName: "decimals" }),
        ]);
        let balance: bigint | null = null;
        if (address) {
          try { balance = await readContract(wagmiConfig, { chainId: cfg.chainId, address: a, abi: erc20Abi, functionName: "balanceOf", args: [address] }); } catch { balance = null; }
        }
        if (live) { setTokError(""); setTok({ symbol: String(symbol), decimals: Number(decimals), balance }); }
      } catch (e) {
        if (!live) return;
        // (only the chain can say it is no token; a node that did not answer is asked again)
        const no = chainSaidNo(e);
        setTokError(no ? "That address is not a token on Ink." : "Could not read that token just now.");
        if (!no && ++tries <= 5) later = setTimeout(() => void read(), 2_000 * tries);
      }
    };
    void read();
    return () => { live = false; clearTimeout(later); };
  }, [cfg, token, address, done]);

  const list = useMemo(() => (tok ? inkAirdropParse(text, tok.decimals, each) : null), [tok, text, each]);
  const blocker = !tok ? null : list ? inkAirdropBlocker(list, tok.balance) : null;
  const args = list && !blocker ? inkAirdropArgs(token, list) : null;
  const typed = text.trim().length > 0;

  async function send() {
    if (!cfg || !air || !address || !tok || !list || !args || busy || held) return;
    setError(""); setDone(null); setLate(null); setBusy(true); newTrade();
    sending.current = true;
    const { symbol, decimals } = tok, lines = text.split(/\r?\n/), paid = new Set<number>();
    /** the list without the lines that are paid (and those of `rows`) */
    const unpaid = (rows: readonly InkAirdropRow[] = []) => { const now = new Set(rows.map((r) => r.line)); return lines.filter((x, i) => x.trim() && !paid.has(i + 1) && !now.has(i + 1)).join("\n"); };
    const sum = (rows: readonly InkAirdropRow[]) => rows.reduce((s, r) => s + r.amount, 0n);
    const landed: Done = { hashes: [], wallets: 0, total: 0n, symbol, decimals };
    let lost = false;
    try {
      // (a list whose end this page has not seen, from before it was opened or from another tab: it may have been paid)
      const k = inkKeptSend(address);
      if (k?.sent && (!k.sent.hash || Date.now() - k.at < GIVE_UP_MS)) {
        const l = { chainId: cfg.chainId, owner: address, air, token: k.token as Hex }, p = { ...k.sent, after: BigInt(k.sent.after) }, { hash } = p;
        const r = hash ? await inkPartDone(l, { ...p, hash }, (late) => setLate(late ? hash : null)) : await inkPartFound(l, p);
        if (r) { known(address, k, r); if (!asKept(k)) setError("Your last list was sent. Look through this one before you send it."); return; }
      }
      await inkMultisend({ chainId: cfg.chainId, owner: address, air, token: args[0], rows: list.rows }, {
        // (a page that was left asks nothing more: the one that is opened next has the rest of the list)
        ready: async () => { if (left.current) throw new Error("left"); await ensureChain(cfg.chainId); },
        late: setLate,
        sent: (p, rows) => inkKeepSend(address, { token, each, text: unpaid(), sent: { ...p, after: String(p.after), rest: unpaid(rows), wallets: rows.length, total: String(sum(rows)), symbol, decimals } }),
        part: (hash, rows) => {
          for (const r of rows) paid.add(r.line);
          landed.hashes.push(hash); landed.wallets += rows.length; landed.total += sum(rows);
          setDone({ ...landed, hashes: [...landed.hashes] }); setText(unpaid());
          inkKeepSend(address, unpaid() || left.current ? { token, each, text: unpaid(), ...(left.current ? { done: { ...landed, total: String(landed.total) } } : {}) } : null);
        },
      });
    } catch (e) {
      const m = inkRefused(e) ? "You cancelled it in your wallet. Nothing was sent." : (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 240);
      setError(paid.size ? `${m.replace(" Nothing was sent.", "")} The wallets still on the list were not paid.` : m);
      // An error that is no refusal, and no name of what was sent: a phone's wallet app may send it yet, and that is looked for
      // before the next one. Everything else is known, and nothing is on its way.
      const k = inkRefused(e) ? null : inkKeptSend(address);
      lost = !!k?.sent && !k.sent.hash;
      if (!left.current && !lost) inkKeepSend(address, paid.size && unpaid() ? { token, each, text: unpaid() } : null);
    } finally {
      sending.current = false;
      setLate(null); setBusy(false);
    }
  }

  if (!air) {
    return (
      <div className="card p-6 text-center" role="status" data-ink-airdrop-off>
        <p className="text-[15px] font-semibold text-fg">The airdrop tool is not switched on yet.</p>
        <p className="mt-2 text-[13px] leading-relaxed text-mut">Its contract has not been deployed on {INKPAD.chainLabel}. Nothing can be sent from this page until it is.</p>
      </div>
    );
  }

  return (
    <div className="space-y-5" data-ink-airdrop>
      <section className="card space-y-4 p-5" aria-label="Token">
        <label className="block"><span className={LABEL}>Token address</span>
          <input className="input mt-1 w-full font-mono text-[13px]" autoComplete="off" spellCheck={false} placeholder="0x..." value={token} readOnly={busy} onChange={(e) => { setToken(e.target.value.trim()); setDone(null); }} data-ink-airdrop-token />
          <span className={HINT}>
            {tokError ? <span className="text-down">{tokError}</span>
              : tok ? `${tok.symbol}. Your wallet holds ${tok.balance === null ? "-" : show(tok.balance, tok.decimals)}.`
              : "The token you want to send, on Ink."}
          </span>
        </label>
      </section>

      <section className="card space-y-4 p-5" aria-label="Wallets">
        <label className="block"><span className={LABEL}>Wallets and amounts</span>
          <textarea className="input mt-1 !min-h-[180px] w-full font-mono text-[12.5px] leading-relaxed" spellCheck={false} placeholder={"0xWallet 1000\n0xWallet 250.5"} value={text} readOnly={busy} onChange={(e) => { setText(e.target.value); setDone(null); }} data-ink-airdrop-list />
          <span className={HINT}>One wallet per line, then the amount. Up to {INK_AIRDROP_MAX} wallets in one airdrop.</span>
        </label>
        <label className="block sm:max-w-xs"><span className={LABEL}>Same amount for every wallet</span>
          <input className="input mt-1 w-full" inputMode="decimal" autoComplete="off" placeholder="Optional" value={each} readOnly={busy} onChange={(e) => setEach(e.target.value.replace(/[^\d.]/g, ""))} data-ink-airdrop-each />
          <span className={HINT}>Used for lines that have a wallet and no amount.</span>
        </label>
      </section>

      <section className="card space-y-3 p-5" aria-label="Summary">
        <dl className="space-y-2 text-[13.5px]">
          <div className="flex items-baseline justify-between gap-3"><dt className="text-mut">Wallets</dt><dd className="font-semibold text-fg" data-ink-airdrop-count>{list && !list.problem ? list.rows.length.toLocaleString("en-US") : "-"}</dd></div>
          <div className="flex items-baseline justify-between gap-3"><dt className="text-mut">Total to send</dt><dd className="font-semibold text-fg" data-ink-airdrop-total>{tok && list && !list.problem ? `${show(list.total, tok.decimals)} ${tok.symbol}` : "-"}</dd></div>
          <div className="flex items-baseline justify-between gap-3"><dt className="text-mut">Fee</dt><dd className="font-semibold text-fg">None, only network gas</dd></div>
        </dl>
        {typed && tok && blocker ? <p className="text-[12.5px] text-down" role="alert" data-ink-airdrop-problem>{blocker}</p> : null}
        {error ? <p className="text-[12.5px] text-down" role="alert">{error}</p> : null}
        <InkLate hash={late} />
        {!isConnected
          ? <ConnectNetworkButton network="evm" label="Connect a wallet" fullWidth />
          : <button type="button" className="btn-primary min-h-[48px] w-full" disabled={!args || busy || held} onClick={send} data-ink-airdrop-send>{busy ? says ?? "Getting ready…" : held ? "Landing on Ink…" : "Send airdrop"}</button>}
        <p className={HINT}>
          Your wallet first approves exactly the total, then signs one transaction that pays every wallet, or a few for a very long list. If any line is wrong the whole transaction is refused and nothing in it is sent. A token with a transfer tax delivers each amount less that tax.
        </p>
        {done ? (
          <p className="text-[13px] text-up" role="status" data-ink-airdrop-done>
            Sent {show(done.total, done.decimals)} {done.symbol} to {done.wallets.toLocaleString("en-US")} wallets.{" "}
            {done.hashes.map((h, i) => (h ? <a key={h} href={inkTxUrl(cfg, h)} target="_blank" rel="noopener noreferrer" className="mr-2 inline-flex items-center gap-1 underline">View transaction{done.hashes.length > 1 ? ` ${i + 1}` : ""} <ExternalLink className="h-3.5 w-3.5" /></a> : null))}
          </p>
        ) : null}
      </section>
    </div>
  );
}
